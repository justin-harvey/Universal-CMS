// Date/time formatting for the public pages (M2).
//
// Event times are stored as ISO strings and must be READ in the organisation's
// timezone (site.config.ts `timezone`), not the build server's. Everything here
// is pure and runs at build time — no runtime JS ships to the page.
import { site } from "@config";

const tz = site.timezone || "America/New_York";

/**
 * "2026-12-24" is a calendar date, not an instant. `new Date()` reads it as
 * midnight UTC, which is the evening before in the Americas, so anchor
 * date-only values at noon UTC and format those in UTC.
 */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in the site's timezone, as "YYYY-MM-DD". */
export function todayInSiteZone(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

/** "Saturday, March 8, 2025" */
export function formatDate(iso: string | undefined | null): string {
  if (!iso) return "";
  const dateOnly = DATE_ONLY.test(iso);
  const d = new Date(dateOnly ? `${iso}T12:00:00Z` : iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: dateOnly ? "UTC" : tz,
  }).format(d);
}

/** "6:30 PM" */
export function formatTime(iso: string | undefined | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: tz,
  }).format(d);
}

/**
 * "Saturday, March 8, 2025 · 6:30 – 8:00 PM" for an event with a start (and
 * optional end on the same day), or just the start otherwise. Timezone-aware.
 */
export function formatEventWhen(startsAt: string, endsAt?: string): string {
  const date = formatDate(startsAt);
  const start = formatTime(startsAt);
  if (!date) return "";
  if (!start) return date;
  if (endsAt) {
    const end = formatTime(endsAt);
    // If end falls on the same calendar day, show a time range; otherwise two full dates.
    if (end && formatDate(endsAt) === date) return `${date} · ${start} – ${end}`;
    if (end) return `${date} · ${start} – ${formatDate(endsAt)} ${end}`;
  }
  return `${date} · ${start}`;
}

/** True once an event's start is in the past (compared at build time). */
export function isPast(iso: string): boolean {
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && d.getTime() < Date.now();
}

// The two rules below are mirrored in SQL by site_fingerprint() (migration 0007),
// which decides whether a deploy is needed. Change them together.

/** True once the expiry day is over. A notice stays up through that day. */
export function isExpired(date: string | undefined | null, now?: Date): boolean {
  return Boolean(date) && date!.slice(0, 10) < todayInSiteZone(now);
}

/** True while a notice's publish date is still in the future. */
export function isNotYetDue(date: string | undefined | null, now?: Date): boolean {
  return Boolean(date) && date!.slice(0, 10) > todayInSiteZone(now);
}
