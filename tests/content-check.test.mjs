import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkProblems, prepareItem } from '../scripts/lib/content-check.mjs';
import { COLLECTIONS, blankRow, saveError, toPayload } from '../src/components/studio/collections.js';

const inPublic = (p) => p === '/map.png';
const prep = (body, extra) => prepareItem({ title: 'T', body, ...extra }, inPublic);

test('images that would break the build are left out and reported', () => {
  for (const src of ['flyer.png', './flyer.png', '/missing.png', 'https://', 'data:x']) {
    const r = prep(`Hi ![our flyer](${src}) there`);
    assert.equal(r.body, 'Hi our flyer there', src);
    assert.equal(r.problems.length, 1, src);
  }
  const ref = prep('![our flyer][f]\n\n[f]: flyer.png');
  assert.doesNotMatch(ref.body, /!\[/);
  for (const src of ['/map.png', 'https://example.org/a.png']) {
    assert.deepEqual(prep(`![x](${src})`), { body: `![x](${src})`, skip: false, problems: [] });
  }
});

test('an item with no title is skipped; an empty answer is only reported', () => {
  assert.equal(prepareItem({ title: ' ', body: 'x' }, inPublic).skip, true);
  const faq = prep('', { needsBody: true });
  assert.deepEqual([faq.skip, faq.problems.length], [false, 1]);
});

test('links are checked against the finished site', () => {
  const pages = { '/': '<main id="main">', '/events': '<h2 id="past">', '/robots.txt': '' };
  const site = { page: (p) => pages[p] ?? null, documents: new Set(['agenda']) };
  const problems = (md) => linkProblems(md, site).length;
  for (const ok of ['/', '/events', '/events/', '/events#past', '/events?x=1', '/robots.txt', '/documents/file/agenda', 'https://x.org', 'mailto:a@b.c', 'tel:555', '#main']) {
    assert.equal(problems(`[x](${ok})`), 0, ok);
  }
  for (const bad of ['/evnts', '/events#nope', '/documents/file/nope', 'www.x.org', 'events', '#', '//x.org']) {
    assert.equal(problems(`[x](${bad})`), 1, bad);
  }
});

test('Studio stores the category it shows, and refuses unfinished rows', () => {
  const spec = COLLECTIONS.documents;
  const row = toPayload(spec, { ...blankRow(spec, ['Notices', 'Forms']), title: 'Budget', slug: 'budget' });
  assert.equal(row.category, 'Notices');
  assert.equal(saveError(spec, row), '');
  const live = { ...row, status: 'published' };
  assert.match(saveError(spec, live), /Choose a PDF/);
  assert.equal(saveError(spec, live, { file: {} }), '');
  assert.equal(saveError(spec, live, { row: { storage_path: 'a.pdf' } }), '');
  assert.equal(saveError(spec, { ...live, legacy_url: 'https://x' }), '');
  assert.match(saveError(COLLECTIONS.events, toPayload(COLLECTIONS.events, { title: 'A', slug: 'a' })), /Starts/);
});
