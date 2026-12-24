import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createMarkdownProcessor } from '@astrojs/markdown-remark';
import { remarkSafe } from '../src/lib/remark-safe.mjs';
import { prefillFromEmail } from '../src/components/studio/collections.js';

const importTs = async (file) => {
  const out = await build({ entryPoints: [file], bundle: true, write: false, format: 'esm', platform: 'node' });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
const { localToInstant, htmlToText, inventedDetails } = await importTs('src/lib/inbound.ts');
const { pdfAccessibility } = await importTs('src/lib/pdf-text.ts');

test('published text cannot carry code', async () => {
  const md = await createMarkdownProcessor({ remarkPlugins: [remarkSafe], syntaxHighlight: false });
  const hostile = ['<script>alert(1)</script>', 'a <img src=x onerror=alert(1)> b', '<svg/onload=alert(1)>', '<iframe src="//x"></iframe>',
    '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](java&#115;cript:alert(1))', '[x](<java\tscript:alert(1)>)', '[x][r]\n\n[r]: javascript:alert(1)',
    '![x](data:text/html;base64,PHN2Zz4=)', '[x](vbscript:x)', '<a href="javascript:alert(1)">x</a>', '<details open ontoggle=alert(1)>', '<!-- --><script>alert(1)</script>',
    '- <script>alert(1)</script>\n- ok', '> <style>*{display:none}</style>', '<javascript:alert(1)>'];
  for (const h of hostile) {
    const { code } = await md.render(h);
    assert.doesNotMatch(code, /<(script|iframe|svg|style|img[^>]*onerror|details)|(href|src)="?\s*(java|vb|data)|<[^>]*\son\w+=/i, h);
  }
  assert.equal((await md.render('a <script>steal()</script> b')).code, '<p>a  b</p>');
  assert.equal((await md.render('- see [the form](javascript:x)')).code.replace(/\n/g, ''), '<ul><li>see the form</li></ul>');
  const { code } = await md.render('**Bold** [a](/events) [b](https://x.org) <mailto:a@b.co> <b>kept words</b>\n\n`<script>`');
  assert.match(code, /<strong>Bold<\/strong>.*href="\/events".*href="https:\/\/x\.org".*href="mailto:a@b\.co".*kept words/s);
});

test('local times survive the clock changes', () => {
  const at = (s) => localToInstant(s, 'America/New_York')?.toISOString() ?? null;
  assert.equal(at('2027-01-09T18:00'), '2027-01-09T23:00:00.000Z');
  assert.equal(at('2027-07-09T18:00'), '2027-07-09T22:00:00.000Z');
  assert.equal(at('2027-03-14T09:00'), '2027-03-14T13:00:00.000Z'); // the day clocks go forward
  assert.equal(at('2027-11-07T09:00'), '2027-11-07T14:00:00.000Z'); // the day they go back
  for (const bad of ['2027-03-14T02:30', '2027-02-30T10:00', '2027-01-09', '2027-01-09T18:00Z', '2027-01-09T18:00-05:00', '']) assert.equal(at(bad), null, bad);
});

test('details the sender did write are not called invented', () => {
  const c = { title: '', location: '', mediaUrl: '', body: 'Call (207) 555-0100 or see [our site](https://town.gov/form). Write clerk@town.gov.' };
  assert.deepEqual(inventedDetails(c, 'call 207.555.0100, www town.gov/form or Clerk@Town.gov'), []);
});

test('HTML mail becomes readable text', () => {
  assert.equal(htmlToText('<head><title>x</title></head><p>Hi&nbsp;all,</p><ul><li>One</li><li>Two &#8211; 2</li></ul><script>x</script>'), 'Hi all,\n\n- One\n- Two – 2');
});

test('a scanned PDF is flagged, even when its picture data spells text markers', () => {
  const scan = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode >>\nstream\n'),
    Buffer.from(' BT Tj TJ /Font '), Buffer.from('\nendstream\nendobj\n')]);
  const text = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 9 >>\nstream\nBT (Hi) Tj ET\nendstream\nendobj\n');
  assert.equal(pdfAccessibility(text), 'has_text');
  assert.equal(pdfAccessibility(scan), 'image_only');
});

test('approving an email starts from what was understood', () => {
  const event = prefillFromEmail({ intent: 'scheduled_event', subject: 'Fwd: x', raw_text: 'raw', classifier_json: { title: 'Picnic', body: 'Bring a dish', location: 'Green', resolved: { startsAt: '2027-01-09T23:00:00Z' } } });
  assert.deepEqual([event.collectionKey, event.initial.title, event.initial.location, event.initial.starts_at !== ''], ['events', 'Picnic', 'Green', true]);
  const cancel = prefillFromEmail({ intent: 'status_alert', classifier_json: { scope: 'event', eventStatus: 'cancelled', resolved: { eventId: 'e1' } } });
  assert.deepEqual([cancel.eventId, cancel.initial.status], ['e1', 'cancelled']);
  assert.equal(prefillFromEmail({ intent: 'status_alert', classifier_json: { scope: 'organisation' } }).initial.pinned, true);
  assert.equal(prefillFromEmail({ intent: 'unknown', subject: 'S', raw_text: 'raw' }).initial.body, 'raw');
});
