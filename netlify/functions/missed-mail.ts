// Runs every hour. Catches email that would otherwise vanish without a word.
//
//   * Too big: Netlify refuses requests over 6 MB before our code runs, which
//     leaves room for about 4 MB of PDF. Postmark keeps retrying and then gives up.
//   * Failed: anything else Postmark could not hand over after all its retries.
//   * Stuck: processing stopped partway and was never retried.
//
// The sender is told once and, for stuck mail, it moves to the review queue.

import { createClient } from "@supabase/supabase-js";
import { site } from "../../site.config";
import { adminNotifyEmail, missedMailEmail, sendMail } from "../../src/lib/mailer";

export const config = { schedule: "@hourly" };

export const TOO_BIG_BYTES = 4 * 1024 * 1024;
const TOO_BIG = "The attached files are too large. The limit is 4 MB for the whole email. Please make the PDF smaller, or ask your website administrator to upload it.";
const FAILED = "The website could not accept it. Please send it again, or ask your website administrator to add it.";

interface Message { MessageID: string; From: string; FromFull?: { Email: string }; Subject?: string; Attachments?: { ContentLength?: number }[] }

export default async () => {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, POSTMARK_SERVER_TOKEN, ADMIN_NOTIFY_ADDRESS } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const siteName = process.env.ORG_NAME || site.name;
  const studioUrl = `${(process.env.PUBLIC_SITE_URL || process.env.URL || "").replace(/\/$/, "")}/studio`;
  const tellAdmin = (subject: string, fromEmail: string, reason: string) => ADMIN_NOTIFY_ADDRESS
    ? sendMail({ to: ADMIN_NOTIFY_ADDRESS, ...adminNotifyEmail({ siteName, subject, fromEmail, reason, studioUrl }) }) : null;

  const { data: stuck } = await db.rpc("release_stuck_inbound");
  for (const m of stuck || []) await tellAdmin(m.subject, m.from_email, "processing stopped partway");

  if (!POSTMARK_SERVER_TOKEN) return;
  const since = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10);
  // "scheduled" = refused, and Postmark is still retrying; "failed" = it gave up.
  for (const status of ["scheduled", "failed"]) {
    const res = await fetch(`https://api.postmarkapp.com/messages/inbound?count=100&offset=0&status=${status}&fromdate=${since}`, {
      headers: { Accept: "application/json", "X-Postmark-Server-Token": POSTMARK_SERVER_TOKEN },
    });
    if (!res.ok) { console.error(`[missed-mail] Postmark ${res.status}`); continue; }
    const { InboundMessages = [] } = (await res.json()) as { InboundMessages?: Message[] };
    for (const m of InboundMessages) {
      const tooBig = (m.Attachments || []).reduce((n, a) => n + (a.ContentLength || 0), 0) > TOO_BIG_BYTES;
      if (status === "scheduled" && !tooBig) continue; // a retry may still succeed
      const from = m.FromFull?.Email || m.From;
      const reason = tooBig ? TOO_BIG : FAILED;
      const { data: isNew } = await db.rpc("record_missed_mail", {
        p_message_id: m.MessageID, p_from: from, p_subject: m.Subject || "", p_reason: reason,
      });
      if (!isNew) continue;
      await sendMail({ to: from, ...missedMailEmail({ siteName, subject: m.Subject || "", reason }) });
      await tellAdmin(m.Subject || "", from, tooBig ? "the files were too large to receive" : "the website could not accept it");
    }
  }
};
