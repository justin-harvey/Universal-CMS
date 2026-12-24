// /undo?token=<token>: take back what an email published (PRD §3.1).
//
// Opening the link only SHOWS what will be undone. Mail scanners open links on
// their own, so the change itself needs the button, which sends a POST.
// The link is the authorization: random, single-use, stored only as a hash, and
// it expires. One undo covers everything that email changed.

import type { Handler } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

const MESSAGES: Record<string, [number, string]> = {
  unknown: [404, "This undo link is not valid."],
  used: [410, "This has already been undone."],
  expired: [410, "This undo link has expired. Ask your website administrator to make the change."],
};

export const handler: Handler = async (event) => {
  const post = event.httpMethod === "POST";
  if (!post && event.httpMethod !== "GET" && event.httpMethod !== "HEAD") return page(405, "Method not allowed.");

  const body = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "";
  const token = (post ? new URLSearchParams(body).get("token") : event.queryStringParameters?.token) || "";
  if (!/^[0-9a-f]{64}$/.test(token)) return page(400, "This undo link is not complete.");

  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return page(500, "Not configured.");
  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const p_hash = createHash("sha256").update(token).digest("hex");

  const { data, error } = await db.rpc(post ? "use_undo" : "peek_undo", { p_hash });
  if (error || !data) return page(500, "Something went wrong, and nothing was changed. Please try again.");
  if (MESSAGES[data.state]) return page(...MESSAGES[data.state]);

  if (!post) {
    const titles: string[] = data.titles || [];
    return page(200, "Undo this update?", `
      <p>This will take back:</p>
      <ul>${titles.map((t) => `<li>${escapeHtml(t)}</li>`).join("") || "<li>Your last update</li>"}</ul>
      <form method="post" action="/undo"><input type="hidden" name="token" value="${token}">
      <button>Yes, undo it</button></form>`);
  }

  // Take it off the site now if it is already live. If it was still waiting for
  // the next batch, visitors never saw it and this costs no deploy.
  const { data: deploy } = await db.rpc("request_urgent_deploy", { p_published_at: data.published_at });
  return page(200, "Done. That update has been undone.", `<p>${
    deploy === "not_live_yet" || deploy === "nothing_to_publish" ? "It had not reached the website yet."
      : deploy === "triggered" ? "The website will change in a few minutes."
        : "The website will change at its next update."}</p>`);
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(statusCode: number, heading: string, content = "") {
  return {
    statusCode,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Undo</title><style>body{font:1.125rem/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1.25rem;color:#0b0c0c}
h1{font-size:1.5rem}button{font:inherit;font-weight:600;min-height:2.75rem;padding:.5rem 1.25rem;border:0;background:#1b365d;color:#fff;cursor:pointer}
button:focus-visible{outline:4px solid #fd0;outline-offset:2px}</style></head>
<body><main><h1>${heading}</h1>${content}</main></body></html>`,
  };
}
