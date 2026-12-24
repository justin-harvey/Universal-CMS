// mail-first-cms: report content problems after a build. Never fails the build.
//
// Reads the notes materialize.mjs left in .content-report.json, checks every link
// against dist/, prints what it found, and on a production build saves the list so
// Studio can show it.

import { createClient } from '@supabase/supabase-js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkProblems } from './lib/content-check.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPORT = join(ROOT, '.content-report.json');
const DIST = join(ROOT, 'dist');

function page(path) {
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return null; }
  if (decoded.split('/').includes('..')) return null;
  const file = extname(decoded) ? join(DIST, decoded) : join(DIST, decoded, 'index.html');
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  return file.endsWith('.html') ? readFileSync(file, 'utf8') : '';
}

async function main() {
  if (!existsSync(REPORT)) return;
  const { items } = JSON.parse(readFileSync(REPORT, 'utf8'));
  const documents = new Set(items.filter((i) => i.collection === 'documents' && !i.skip).map((i) => i.slug));
  const problems = [];
  for (const item of items) {
    const all = [...item.problems, ...(item.skip ? [] : linkProblems(item.body, { page, documents }))];
    for (const message of new Set(all)) {
      problems.push({ collection: item.collection, slug: item.slug, title: item.title || item.slug, message });
    }
  }
  if (problems.length === 0) console.log('[content] no problems found');
  for (const p of problems) console.log(`[content] ${p.collection}/${p.slug}: ${p.message}`);

  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CONTEXT } = process.env;
  if (CONTEXT !== 'production' || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { error } = await db.rpc('save_content_problems', { p_problems: problems });
  if (error) console.warn(`[content] could not save the report: ${error.message}`);
}

main().catch((e) => console.warn(`[content] report skipped: ${e.message}`));
