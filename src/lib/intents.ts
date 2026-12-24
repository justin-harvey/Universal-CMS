// The email intents the classifier maps a message to (PRD §3.1), plus the JSON
// schema the model is constrained to. Kept as data so both the Netlify
// classifier function and any test harness share one definition.
//
// Six intents, matching the public.email_intent DB enum (0004) and the Studio's
// INTENT_TO_COLLECTION map (M5):
//   announcement / scheduled_event / status_alert / media_link / document / unknown
// `document` is an emailed file (PDF) to publish to the library; `unknown` is a
// request a human must handle (layout/design/billing or anything off-model) and
// is always routed to review.

export type EmailIntent =
  | "announcement"      // news, notices, general updates (optional expiry/pin)
  | "scheduled_event"   // dated event/meeting/service (timezone-aware)
  | "status_alert"      // cancellation / closure / urgent banner
  | "media_link"        // external video/livestream URL
  | "document"          // an attached PDF (bulletin/agenda/newsletter/form)
  | "unknown";          // off-model request — always held for a human

export interface Classification {
  intent: EmailIntent;
  confidence: number;          // 0..1 — below site.email.reviewThreshold => pending_review
  title: string;
  /** 1–2 sentence plain-text summary for cards/meta. */
  summary: string;
  /** Markdown body for announcements / event descriptions / document cover note. */
  body: string;
  /** Document category (for intent=document); else "". */
  category: string;
  /** Local wall-clock time, "YYYY-MM-DDTHH:MM" with no offset; else "". Converted in inbound.ts. */
  startsAt: string;
  endsAt: string;
  location: string;
  /** Event lifecycle for scheduled_event/status_alert; "" otherwise. */
  eventStatus: "scheduled" | "cancelled" | "rescheduled" | "";
  /** The id, from the list given to the model, of the event on the site this email is about; else "". */
  matchesEventId: string;
  /** For status_alert: one event, or the whole organisation being closed; else "". */
  scope: "event" | "organisation" | "";
  /** ISO date an announcement should drop off the site; else "". */
  expiresAt: string;
  /** Pin an announcement to the top. */
  pinned: boolean;
  /** External media URL for media_link; else "". */
  mediaUrl: string;
  /** True when the sender asked for something a human must do (intent=unknown). */
  needsHuman: boolean;
  /** One line explaining the classification, for the review queue. */
  reasoning: string;
}

// JSON Schema for output_config.format. additionalProperties:false and every
// field required, per structured-output constraints. The timezone + current
// local time are injected into the prompt (from site.config), not the schema.
export const CLASSIFICATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    intent: {
      type: "string",
      enum: ["announcement", "scheduled_event", "status_alert", "media_link", "document", "unknown"],
    },
    confidence: { type: "number" },
    title: { type: "string" },
    summary: { type: "string" },
    body: { type: "string" },
    category: { type: "string" },
    startsAt: { type: "string" },
    endsAt: { type: "string" },
    location: { type: "string" },
    eventStatus: { type: "string", enum: ["scheduled", "cancelled", "rescheduled", ""] },
    matchesEventId: { type: "string" },
    scope: { type: "string", enum: ["event", "organisation", ""] },
    expiresAt: { type: "string" },
    pinned: { type: "boolean" },
    mediaUrl: { type: "string" },
    needsHuman: { type: "boolean" },
    reasoning: { type: "string" },
  },
  required: [
    "intent", "confidence", "title", "summary", "body", "category",
    "startsAt", "endsAt", "location", "eventStatus", "matchesEventId", "scope", "expiresAt", "pinned",
    "mediaUrl", "needsHuman", "reasoning",
  ],
} as const;
