// mail-first-cms: write dist/_headers (Netlify's format) after a build.
//
//   node scripts/headers.mjs [dist]
//
// The policy allows our own scripts, plus the exact inline scripts Astro puts in
// the Studio page, by hash. Anything injected into a page is not on the list and
// will not run. Generated so the hashes always match the build.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dist = resolve(process.argv[2] || 'dist');
const hashes = new Set();
for (const file of readdirSync(dist, { recursive: true })) {
  if (!String(file).endsWith('.html')) continue;
  const html = readFileSync(join(dist, String(file)), 'utf8');
  for (const [, attrs, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/.test(attrs) || !code.trim()) continue;
    if (!String(file).replace(/\\/g, '/').startsWith('studio/')) {
      throw new Error(`Unexpected inline script in ${file}. Public pages must have none.`);
    }
    hashes.add(`'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  }
}

const api = process.env.PUBLIC_SUPABASE_URL ? new URL(process.env.PUBLIC_SUPABASE_URL).origin : '';
const csp = [
  "default-src 'none'",
  `script-src 'self' ${[...hashes].join(' ')}`.trim(),
  "style-src 'self' 'unsafe-inline'", // Astro and Studio write small inline styles
  "img-src 'self' https: data:",
  "font-src 'self'",
  `connect-src 'self' ${api} ${api.replace(/^http/, 'ws')}`.trim(),
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

writeFileSync(join(dist, '_headers'), `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`);
console.log(`[headers] wrote _headers (${hashes.size} inline script(s) allowed)`);
