// mail-first-cms: the code gate. Fails the deploy on faults in the CODE.
//
// Builds the site from tests/sample-content.mjs into a scratch folder and runs the
// accessibility, link and no-JavaScript audits on it. Sample content makes this
// stricter than auditing the real site, which may be empty, and means an editor's
// typo can never block a deploy (content is checked by content-report.mjs).
//
// Content batches arrive through a build hook and change no code, so they skip it.

import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleContent } from '../tests/sample-content.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONTENT = join(ROOT, 'src', 'content');
const collections = ['announcements', 'events', 'documents', 'groups', 'faqs'];
const run = (cmd, args, env = {}) =>
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
const clear = () => {
  for (const c of collections) {
    for (const f of readdirSync(join(CONTENT, c))) if (f.endsWith('.md')) rmSync(join(CONTENT, c, f));
  }
};

if (process.env.INCOMING_HOOK_URL || process.env.INCOMING_HOOK_TITLE) {
  console.log('[gate] content batch, no code change: skipping the code gate');
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), 'cms-gate-'));
const saved = join(scratch, 'content');
const dist = join(scratch, 'dist');
let ok = false;
cpSync(CONTENT, saved, { recursive: true });
try {
  clear();
  for (const [path, text] of Object.entries(sampleContent())) {
    mkdirSync(join(CONTENT, path, '..'), { recursive: true });
    writeFileSync(join(CONTENT, path), text);
  }
  run('npx', ['astro', 'build', '--outDir', dist]);
  run(process.execPath, ['scripts/headers.mjs', dist]);
  for (const f of readdirSync(dist, { recursive: true }).map(String).filter((f) => f.endsWith('.html'))) {
    const leak = readFileSync(join(dist, f), 'utf8').match(/SAMPLE-[A-Z]+/);
    if (leak) throw new Error(`${leak[0]} content reached ${f}`);
  }
  if (!existsSync(process.env.PLAYWRIGHT_CHROMIUM_PATH || '')) run('npx', ['--yes', 'playwright', 'install', 'chromium']);
  run(process.execPath, ['scripts/audit-ci.mjs'], { AUDIT_DIST: dist });
  ok = true;
} catch (e) {
  console.error(`\n[gate] FAILED: ${e.message}`);
} finally {
  clear();
  cpSync(saved, CONTENT, { recursive: true });
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
