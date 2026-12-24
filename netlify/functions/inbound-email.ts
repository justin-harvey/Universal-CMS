// POST /api/inbound-email: Postmark Inbound webhook (PRD §3.1).
//
//   1. authenticate the webhook; ignore auto-replies
//   2. claim the email (exact approved sender, one worker, resumes after a crash)
//   3. save the PDFs, so nothing is lost if a person has to review it
//   4. classify with Claude, then check the result with the rules in src/lib/inbound.ts
//   5. publish in one transaction with a receipt and undo link, or hold for review
//
// Env (function-only, never PUBLIC_*): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// POSTMARK_WEBHOOK_TOKEN, ANTHROPIC_API_KEY, POSTMARK_SERVER_TOKEN + MAIL_FROM
// (outbound), ORG_NAME, ADMIN_NOTIFY_ADDRESS, PUBLIC_SITE_URL, and optionally
// SITE_TIMEZONE, REVIEW_THRESHOLD, UNDO_WINDOW_HOURS (default: site.config.ts).

import type { Handler } from "@netlify/functions";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { site } from "../../site.config";
import { classifyEmail } from "../../src/lib/classify";
import type { Classification } from "../../src/lib/intents";
import {
  decide, htmlToText, localNow, readSenderAuth, resolve,
  type Decision, type Header, type SavedFile, type SiteEvent,
} from "../../src/lib/inbound";
import { pdfAccessibility, sanitizeFilename } from "../../src/lib/pdf-text";
import { adminNotifyEmail, heldSenderEmail, receiptEmail, rejectEmail, sendMail } from "../../src/lib/mailer";

const TIMEZONE = process.env.SITE_TIMEZONE || site.timezone;
const REVIEW_THRESHOLD = Number(process.env.REVIEW_THRESHOLD) || site.email.reviewThreshold;
const UNDO_HOURS = Number(process.env.UNDO_WINDOW_HOURS) || site.email.undoWindowHours;
// ORG_NAME, not SITE_NAME: Netlify reserves SITE_NAME for the site slug.
const SITE_NAME = process.env.ORG_NAME || site.name;
const SITE_URL = (process.env.PUBLIC_SITE_URL || process.env.URL || "").replace(/\/$/, "");
const HOURLY_PUBLISH_CAP = 10; // stops a runaway loop
const HOURLY_HELD_CAP = 10;    // stops a flood of forged mail filling inboxes and storage
const BUCKET = "documents";

interface Attachment { Name: string; ContentType: string; ContentLength: number; Content: string }
interface PostmarkInbound {
  MessageID?: string;
  FromFull?: { Email: string; Name?: string };
  From?: string;
  OriginalRecipient?: string;
  Subject?: string;
  TextBody?: string;
  HtmlBody?: string;
  Attachments?: Attachment[];
  Headers?: Header[];
}
interface Claim {
  state: "claimed" | "busy" | "done" | "unknown_sender";
  id: string; can_publish: boolean; published_last_hour: number; held_last_hour: number; events: SiteEvent[];
}

const reply = (statusCode: number, body: string) => ({ statusCode, body });

export const handler: Handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, "Method not allowed.");
  if (!sameSecret(event.queryStringParameters?.token, process.env.POSTMARK_WEBHOOK_TOKEN)) return reply(401, "Unauthorized.");

  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return reply(500, "Not configured.");
  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  let mail: PostmarkInbound;
  try {
    mail = JSON.parse((event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body) || "{}");
  } catch {
    return reply(400, "Bad JSON.");
  }
  if (isAutoReply(mail)) return reply(200, "Ignored: auto-reply.");

  const from = (mail.FromFull?.Email || mail.From || "").trim().toLowerCase();
  const subject = mail.Subject || "";
  const text = (mail.TextBody || "").trim() || htmlToText((mail.HtmlBody || "").slice(0, 300_000));
  const { spf, verified } = readSenderAuth(mail.Headers);
  const attachments = mail.Attachments || [];

  const { data, error: claimError } = await db.rpc("claim_inbound", {
    p_message_id: mail.MessageID || "", p_from: from, p_from_name: mail.FromFull?.Name || "",
    p_to: mail.OriginalRecipient || "", p_subject: subject, p_text: text, p_spf: spf, p_verified: verified,
    p_attachments: attachments.map((a) => ({ filename: a.Name, content_type: a.ContentType, size: a.ContentLength })),
  });
  if (claimError) return reply(500, "Could not record email."); // Postmark will retry
  const claim = data as Claim;
  if (claim.state === "unknown_sender") return reply(200, "Dropped: unrecognized sender.");
  if (claim.state === "done") return reply(200, "Already processed.");
  if (claim.state === "busy") return reply(503, "In progress, try again later."); // retried in case that attempt died

  const close = (status: string, reason: string) =>
    db.rpc("close_inbound", { p_id: claim.id, p_status: status, p_reason: reason });

  if (!verified && claim.held_last_hour >= HOURLY_HELD_CAP) {
    await close("rejected", "too many unconfirmed emails in an hour");
    return reply(200, "Rejected: too many unconfirmed emails.");
  }

  const holdForReview = async (reason: string) => {
    await close("pending_review", reason);
    if (claim.held_last_hour < HOURLY_HELD_CAP) {
      await sendMail({ to: from, ...heldSenderEmail({ siteName: SITE_NAME, verified }) });
      const admin = process.env.ADMIN_NOTIFY_ADDRESS;
      if (admin) {
        await sendMail({ to: admin, ...adminNotifyEmail({
          siteName: SITE_NAME, subject, fromEmail: from, reason, studioUrl: `${SITE_URL}/studio`,
        }) });
      }
    }
    return reply(200, `Held for review: ${reason}.`);
  };

  // Save the PDFs first. Everything after this can fail without losing them.
  const pdfs = attachments.map((a) => ({ a, buf: isPdf(a) })).filter((x): x is { a: Attachment; buf: Buffer } => x.buf !== null);
  if (attachments.length > 0 && pdfs.length === 0 && !text) {
    const reason = "We can only publish PDF files. Please save your document as a PDF and send it again.";
    await close("rejected", reason);
    await sendMail({ to: from, ...rejectEmail({ siteName: SITE_NAME, reason }) });
    return reply(200, "Rejected: unsupported attachment.");
  }
  const files: SavedFile[] = [];
  for (const [i, { a, buf }] of pdfs.entries()) {
    const path = `inbound/${claim.id}/${i + 1}-${sanitizeFilename(a.Name)}`;
    const up = await db.storage.from(BUCKET).upload(path, buf, { contentType: "application/pdf", upsert: true });
    if (up.error) return holdForReview(`a PDF could not be saved: ${up.error.message}`);
    files.push({ filename: a.Name || "document.pdf", storage_path: path, accessibility: pdfAccessibility(buf) });
  }
  if (files.length) await db.rpc("annotate_inbound", { p_id: claim.id, p_attachments: files, p_classification: null });

  const now = new Date();
  let result: Classification;
  try {
    result = await classifyEmail({
      subject, body: text, timezone: TIMEZONE, localTime: localNow(now, TIMEZONE), categories: site.documentCategories,
      attachments: attachments.map((a) => ({ name: a.Name, contentType: a.ContentType })),
      events: claim.events.map((e) => ({ id: e.id, title: e.title, when: localNow(new Date(e.starts_at), TIMEZONE) })),
    });
  } catch {
    return holdForReview("the classifier was unavailable");
  }

  const context = {
    source: `${subject}\n${text}`, files, events: claim.events, categories: site.documentCategories,
    timezone: TIMEZONE, now, reviewThreshold: REVIEW_THRESHOLD, suffix: claim.id.slice(0, 8),
  };
  const resolved = resolve(result, context);
  await db.rpc("annotate_inbound", { p_id: claim.id, p_attachments: null, p_classification: { ...result, resolved } });

  // Who sent it comes before what it says.
  const decision: Decision = !verified ? { ok: false, reason: "could not confirm it really came from this address" }
    : !claim.can_publish ? { ok: false, reason: "this sender is set to always review" }
    : claim.published_last_hour >= HOURLY_PUBLISH_CAP ? { ok: false, reason: "hourly limit for automatic publishing reached" }
    : decide(result, resolved, context);
  if (!decision.ok) return holdForReview(decision.reason);

  const token = randomBytes(32).toString("hex");
  const { error: publishError } = await db.rpc("publish_inbound", {
    p_id: claim.id, p_items: decision.items,
    p_undo_hash: createHash("sha256").update(token).digest("hex"), p_undo_hours: UNDO_HOURS,
  });
  if (publishError) return holdForReview(`publishing failed: ${publishError.message}`);

  await sendMail({ to: from, ...receiptEmail({
    siteName: SITE_NAME, title: decision.title, liveUrl: `${SITE_URL}${decision.livePath}`,
    undoUrl: `${SITE_URL}/undo?token=${token}`, liveWhen: await liveWhen(db, decision.urgent),
    accessibilityWarning: decision.accessibilityWarning,
  }) });
  return reply(200, "Published.");
};

function sameSecret(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(given), hash(expected));
}

function isAutoReply(mail: PostmarkInbound): boolean {
  const auto = mail.Headers?.find((h) => h.Name.toLowerCase() === "auto-submitted")?.Value || "";
  if (auto && auto.toLowerCase() !== "no") return true;
  return /^(out of office|automatic reply|auto[- ]?reply|undeliverable|delivery status)/i.test((mail.Subject || "").trim());
}

/** The decoded file if it really is a PDF, whatever type the mail program gave it. */
function isPdf(a: Attachment): Buffer | null {
  if (!/pdf|octet-stream/i.test(a.ContentType || "") && !/\.pdf$/i.test(a.Name || "")) return null;
  const buf = Buffer.from(a.Content || "", "base64");
  return buf.subarray(0, 1024).includes("%PDF-") ? buf : null;
}

/** Asks for a deploy if it cannot wait, and says when visitors will see the change. */
async function liveWhen(db: SupabaseClient, urgent: boolean): Promise<string> {
  if (urgent) {
    const { data } = await db.rpc("request_urgent_deploy");
    if (data === "triggered") return "in a few minutes";
  }
  const { data: status } = await db.rpc("deploy_status");
  if (!status?.next_batch_at) return "at the next website update";
  const at = new Date(status.next_batch_at), timeZone = status.timezone;
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(at);
  const day = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(at);
  return `around ${time} on ${day}`;
}
