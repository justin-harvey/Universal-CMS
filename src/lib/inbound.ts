// The rules for publishing by email, kept free of I/O so they can be tested.
//
// The classifier READS an email. It does not decide what is safe. Everything it
// returns is checked here against the email itself and the site, and anything
// that does not add up goes to a person.

import type { Classification } from "./intents";

export interface Header { Name: string; Value: string }

// ── who sent it ──────────────────────────────────────────────────────────────

/**
 * Postmark runs SpamAssassin on every inbound email and lists the tests that hit
 * in X-Spam-Tests. DKIM_VALID_AU means a valid signature from the domain in the
 * From address, which a forger cannot produce. DKIM_VALID alone is NOT enough: it
 * passes for a forger who signs with a domain of their own.
 *
 * A sender can add an X-Spam-Tests header of their own, so if there is more than
 * one, none is trusted.
 */
export function readSenderAuth(headers: Header[] = []): { spf: boolean | null; verified: boolean } {
  const found = headers.filter((h) => h.Name.toLowerCase() === "x-spam-tests");
  if (found.length !== 1) return { spf: null, verified: false };
  const tests = new Set(found[0].Value.toUpperCase().split(/[\s,]+/));
  const spf = tests.has("SPF_PASS") ? true : [...tests].some((t) => /^SPF_(SOFT)?FAIL$/.test(t)) ? false : null;
  return { spf, verified: tests.has("DKIM_VALID_AU") };
}

// ── what it says ─────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…" };

/** Readable text from an HTML-only email. Keeps link addresses. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href, inner) => {
      const label = inner.replace(/<[^>]+>/g, "").trim();
      return !label || label === href ? href : `${label} (${href})`;
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\b[^>]*>|<\/(p|div|tr|h[1-6]|ul|ol|table)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(x?)([0-9a-f]+);/gi, (m, hex, n) => {
      const code = parseInt(n, hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ── when it happens ──────────────────────────────────────────────────────────

function wallClock(at: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** "Wednesday 2026-12-23T21:47", what a clock on the organisation's wall shows. */
export function localNow(at: Date, timeZone: string): string {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(at);
  return `${weekday} ${wallClock(at, timeZone)}`;
}

/**
 * A local wall-clock time ("2027-01-09T18:00") as an instant, or null if it is
 * not exactly that. An offset or "Z" is refused: the model is told not to add
 * one, so if it did, its idea of the time cannot be trusted.
 */
export function localToInstant(local: string, timeZone: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?$/.exec(local.trim());
  if (!m) return null;
  const asUtc = Date.parse(`${m[1]}:00Z`);
  if (Number.isNaN(asUtc)) return null;
  let t = asUtc;
  for (let i = 0; i < 2; i++) t -= Date.parse(`${wallClock(new Date(t), timeZone)}:00Z`) - asUtc;
  return wallClock(new Date(t), timeZone) === m[1] ? new Date(t) : null; // rejects Feb 30 and skipped hours
}

// ── is it grounded in the email? ─────────────────────────────────────────────

const digits = (s: string) => s.replace(/\D/g, "");

/** Links, email addresses and phone numbers in the result that the sender never wrote. */
export function inventedDetails(c: Classification, source: string): string[] {
  const haystack = source.toLowerCase();
  const sourceDigits = digits(source);
  const text = [c.title, c.body, c.location, c.mediaUrl].join("\n");
  const invented: string[] = [];
  const addresses = [
    ...[...text.matchAll(/\]\(\s*<?([^)>\s]+)/g)].map((m) => m[1]),
    ...[...text.matchAll(/https?:\/\/[^\s)>\]"'*]+/gi)].map((m) => m[0]),
    ...[...text.matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)].map((m) => m[0]),
  ];
  for (const a of addresses) {
    const bare = a.toLowerCase().replace(/^(https?:\/\/|mailto:|tel:)/, "").replace(/[.,;:!?/]+$/, "");
    const known = /^tel:/i.test(a) ? sourceDigits.includes(digits(a)) : haystack.includes(bare);
    if (!known) invented.push(a);
  }
  for (const m of text.matchAll(/(?:\+?\d[\s().-]*)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)) {
    if (!sourceDigits.includes(digits(m[0]).slice(-10))) invented.push(m[0].trim());
  }
  return [...new Set(invented)];
}

// ── decide ───────────────────────────────────────────────────────────────────

export interface SavedFile { filename: string; storage_path: string; accessibility: string }
export interface SiteEvent { id: string; title: string; starts_at: string }
export interface Context {
  source: string;               // subject + body, as sent
  files: SavedFile[];           // PDFs already saved
  events: SiteEvent[];          // upcoming, on the site
  categories: string[];
  timezone: string;
  now: Date;
  reviewThreshold: number;
  suffix: string;               // makes slugs unique
}
/** Dates worked out here, so Studio can prefill the approval form with them. */
export interface Resolved { startsAt: string | null; endsAt: string | null; eventId: string | null; category: string }
export type Decision =
  | { ok: true; items: Record<string, unknown>[]; livePath: string; urgent: boolean; title: string; accessibilityWarning: boolean }
  | { ok: false; reason: string };

export function resolve(c: Classification, ctx: Context): Resolved {
  return {
    startsAt: localToInstant(c.startsAt, ctx.timezone)?.toISOString() ?? null,
    endsAt: localToInstant(c.endsAt, ctx.timezone)?.toISOString() ?? null,
    eventId: ctx.events.some((e) => e.id === c.matchesEventId) ? c.matchesEventId : null,
    category: ctx.categories.find((x) => x.toLowerCase() === c.category.trim().toLowerCase()) ?? "",
  };
}

export function slugify(s: string): string {
  return (s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f'"’]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "") || "untitled";
}

const hold = (reason: string): Decision => ({ ok: false, reason });
const YEAR = 365 * 86400_000;

export function decide(c: Classification, r: Resolved, ctx: Context): Decision {
  const title = c.title.trim();
  if (c.needsHuman || c.intent === "unknown") return hold("needs a person (not something the site can do by email)");
  if (!(c.confidence >= ctx.reviewThreshold)) return hold(`low confidence (${Math.round((c.confidence || 0) * 100)}%)`);
  if (!title && c.intent !== "document") return hold("no title could be found");

  const invented = inventedDetails(c, ctx.source);
  if (invented.length) return hold(`contains details that are not in the email: ${invented.slice(0, 3).join(", ")}`);

  const today = wallClock(ctx.now, ctx.timezone).slice(0, 10);
  const expires = c.expiresAt.trim().slice(0, 10);
  if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(expires)))) return hold("the end date is unclear");
  if (expires && expires < today) return hold("the end date has already passed");

  const starts = r.startsAt ? Date.parse(r.startsAt) : NaN;
  const ends = r.endsAt ? Date.parse(r.endsAt) : NaN;
  const badTime = () => {
    if (Number.isNaN(starts)) return "no clear date and time";
    if (starts < ctx.now.getTime() - 3600_000) return "the date is in the past";
    if (starts > ctx.now.getTime() + 2 * YEAR) return "the date is more than two years away";
    if (c.endsAt.trim() && !(ends > starts)) return "the end time is unclear";
    return "";
  };
  const slug = `${slugify(title)}-${ctx.suffix}`;
  const base = { livePath: "/", urgent: false, title, accessibilityWarning: false };
  const announcement = (extra: Record<string, unknown>) =>
    ({ op: "announcement", slug, title, body: c.body, publish_date: today, expires_on: expires || null, pinned: c.pinned, ...extra });

  switch (c.intent) {
    case "document": {
      if (ctx.files.length === 0) return hold("a document email with no usable PDF");
      const single = ctx.files.length === 1;
      const items = ctx.files.map((f, i) => {
        const name = (single && title) || f.filename.replace(/\.pdf$/i, "").replace(/[-_]+/g, " ").trim() || "Document";
        return {
          op: "document", slug: `${slugify(name)}-${ctx.suffix}${single ? "" : `-${i + 1}`}`, title: name,
          category: r.category, storage_path: f.storage_path, accessibility: f.accessibility,
        };
      });
      return {
        ok: true, ...base, items, title: single ? items[0].title : `${items.length} documents`,
        livePath: single ? `/documents/file/${items[0].slug}` : "/documents",
        accessibilityWarning: ctx.files.some((f) => f.accessibility === "image_only"),
      };
    }

    case "scheduled_event": {
      if (r.eventId) return hold("an event like this is already on the site");
      const problem = badTime();
      if (problem) return hold(problem);
      return { ok: true, ...base, livePath: "/events", items: [{
        op: "event", slug, title, body: c.body, starts_at: r.startsAt, ends_at: r.endsAt,
        location: c.location, status: "scheduled", media_url: c.mediaUrl,
      }] };
    }

    case "status_alert": {
      // The whole organisation: an urgent notice that takes itself down.
      if (c.scope === "organisation") {
        const last = expires || (r.endsAt ?? r.startsAt
          ? wallClock(new Date((r.endsAt ?? r.startsAt)!), ctx.timezone).slice(0, 10) : "");
        if (!last) return hold("a closure with no clear end date");
        if (last < today) return hold("the date is in the past");
        return { ok: true, ...base, urgent: true, items: [announcement({ expires_on: last, pinned: true })] };
      }
      // One event: change the event that is on the site, never add a second one.
      if (!r.eventId) return hold("could not tell which event this is about");
      const event = ctx.events.find((e) => e.id === r.eventId)!;
      if (c.eventStatus === "cancelled") {
        return { ok: true, ...base, title: `${event.title} (cancelled)`, urgent: true, livePath: "/events",
          items: [{ op: "event_update", id: r.eventId, status: "cancelled", starts_at: null, ends_at: null, note: c.body }] };
      }
      if (c.eventStatus === "rescheduled") {
        const problem = badTime();
        if (problem) return hold(`rescheduled, but ${problem}`);
        return { ok: true, ...base, title: `${event.title} (rescheduled)`, urgent: true, livePath: "/events",
          items: [{ op: "event_update", id: r.eventId, status: "rescheduled", starts_at: r.startsAt, ends_at: r.endsAt, note: c.body }] };
      }
      return hold("could not tell whether the event is cancelled or moved");
    }

    case "media_link": {
      if (!/^https?:\/\/\S+$/i.test(c.mediaUrl)) return hold("no usable video link");
      const body = c.body.includes(c.mediaUrl) ? c.body : `${c.body}\n\n<${c.mediaUrl}>`.trim();
      return { ok: true, ...base, items: [announcement({ body })] };
    }

    default:
      if (!c.body.trim()) return hold("no message text could be found");
      return { ok: true, ...base, items: [announcement({})] };
  }
}
