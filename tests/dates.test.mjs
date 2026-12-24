import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const out = await build({
  entryPoints: ['src/lib/format.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
  alias: { '@config': './site.config.ts' },
});
const f = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

test('calendar dates show the day that was entered', () => {
  assert.equal(f.formatDate('2026-12-24'), 'Thursday, December 24, 2026');
  assert.equal(f.formatDate('2027-01-10T01:00:00Z'), 'Saturday, January 9, 2027'); // an instant, in site time
});
test('a notice stays up through its last day and waits for its first', () => {
  const lateEvening = new Date('2026-12-25T03:00:00Z'); // 10 PM Dec 24, Eastern
  assert.equal(f.isExpired('2026-12-24', lateEvening), false);
  assert.equal(f.isExpired('2026-12-24', new Date('2026-12-25T05:01:00Z')), true);
  assert.equal(f.isNotYetDue('2026-12-25', lateEvening), true);
  assert.equal(f.isNotYetDue('2026-12-24', lateEvening), false);
  assert.equal(f.isExpired(null), false);
});
