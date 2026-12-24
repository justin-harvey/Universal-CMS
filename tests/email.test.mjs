// The real email functions against the real SQL. Stood in for: the mail service,
// file storage and the classifier's answer (its judgement needs live testing).
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { freshDatabase } from './database.mjs';

Object.assign(process.env, {
  SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k', POSTMARK_WEBHOOK_TOKEN: 't', ANTHROPIC_API_KEY: 'x',
  POSTMARK_SERVER_TOKEN: 'p', MAIL_FROM: 'site@town.gov', ADMIN_NOTIFY_ADDRESS: 'admin@town.gov',
  PUBLIC_SITE_URL: 'https://town.gov', ORG_NAME: 'Town', SITE_TIMEZONE: 'America/New_York',
});
async function load(entry) {
  const out = await build({ entryPoints: [entry], bundle: true, write: false, format: 'cjs', platform: 'node' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports;
}
const { handler: inbound } = await load('netlify/functions/inbound-email.ts');
const { handler: undo } = await load('netlify/functions/undo.ts');
const { default: missedMail } = await load('netlify/functions/missed-mail.ts');

let db, sent, stored, answer, asked, postmark;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input.url || input);
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
  const rpc = url.match(/\/rpc\/(\w+)/);
  if (rpc) {
    const entries = Object.entries(body || {});
    try {
      await db.exec(`set app.role = 'service_role'`);
      const { rows } = await db.query(
        `select ${rpc[1]}(${entries.map(([k], i) => `${k} => $${i + 1}`).join(', ')}) as v`,
        entries.map(([, v]) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v)),
      );
      return json(rows[0].v === '' ? null : rows[0].v);
    } catch (e) { return json({ message: e.message }, 400); }
  }
  if (url.includes('anthropic')) {
    asked = JSON.stringify(body);
    if (answer === null) return json({ error: { message: 'down' } }, 400);
    return json({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'text', text: JSON.stringify(answer) }] });
  }
  if (url.includes('postmarkapp.com/messages')) return json({ InboundMessages: postmark[url.match(/status=(\w+)/)[1]] || [] });
  if (url.includes('postmarkapp.com/email')) { sent.push(body); return json({}); }
  if (url.includes('/storage/')) { stored.push(decodeURIComponent(url.split('/object/')[1])); return json({ Key: 'k' }); }
  throw new Error(`unexpected request: ${url}`);
};

const signed = (tests = 'DKIM_SIGNED,DKIM_VALID,DKIM_VALID_AU,SPF_PASS') => [{ Name: 'X-Spam-Tests', Value: tests }];
const reading = (extra) => ({
  intent: 'announcement', confidence: 0.97, title: 'Office closed Friday', summary: '', body: 'The office is closed Friday.',
  category: '', startsAt: '', endsAt: '', location: '', eventStatus: '', matchesEventId: '', scope: '', expiresAt: '',
  pinned: false, mediaUrl: '', needsHuman: false, reasoning: '', ...extra,
});
let n = 0;
async function email(mail = {}, reads = {}) {
  answer = reads === null ? null : reading(reads);
  const r = await inbound({ httpMethod: 'POST', queryStringParameters: { token: 't' }, body: JSON.stringify({
    MessageID: `m${++n}`, FromFull: { Email: 'clerk@town.gov' }, Subject: 'Office closed Friday',
    TextBody: 'The office is closed Friday.', Headers: signed(), ...mail,
  }) });
  return r.body;
}
const rows = async (sql) => (await db.query(sql)).rows;
const live = async () => Number((await rows(`select (select count(*) from announcements where status = 'published')
  + (select count(*) from events where publish = 'published') + (select count(*) from documents where status = 'published') as n`))[0].n);
const inDays = (d, time = '18:00') => `${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(Date.now() + d * 86400_000)}T${time}`;
const picnic = async () => (await rows(`insert into events (slug, title, body, starts_at, publish)
  values ('picnic', 'Picnic', 'Bring a dish.', now() + interval '3 days', 'published') returning id, starts_at`))[0];
const undoLink = () => sent.at(-1).TextBody.match(/token=([0-9a-f]{64})/)[1];
const open = (token) => undo({ httpMethod: 'GET', queryStringParameters: { token } });
const press = (token) => undo({ httpMethod: 'POST', body: `token=${token}` });
const pdf = (name = 'agenda.pdf', type = 'application/pdf') => ({ Name: name, ContentType: type, ContentLength: 30,
  Content: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 9 >>\nstream\nBT (Hi) Tj ET\nendstream\nendobj\n').toString('base64') });

beforeEach(async () => {
  db = await freshDatabase();
  sent = []; stored = []; postmark = {};
  await db.exec(`insert into approved_senders (email, can_publish) values ('Clerk@Town.gov ', true);
    update deploy_control set hook_url = 'https://hook.test', built_fingerprint = site_fingerprint()`);
});

test('a good email is published, with a receipt', async () => {
  assert.equal(await email(), 'Published.');
  assert.equal(await live(), 1);
  assert.match(sent[0].Subject, /Accepted/);
  assert.match(sent[0].TextBody, /around 5:00 PM/);
});

test('forged senders never publish', async () => {
  const forged = {
    'no signature': [], 'signature fails': signed('DKIM_SIGNED,DKIM_INVALID,SPF_FAIL'),
    'signed by the forger\'s own domain': signed('DKIM_SIGNED,DKIM_VALID,SPF_PASS'),
    'added their own result header': [...signed(), ...signed('DKIM_INVALID')],
    'other headers claim a pass': [{ Name: 'Authentication-Results', Value: 'x; dkim=pass spf=pass' }, { Name: 'Received-SPF', Value: 'pass' }],
  };
  for (const [name, Headers] of Object.entries(forged)) assert.match(await email({ Headers }), /^Held for review: could not confirm/, name);
  for (const Email of ['%@town.gov', 'clerk_town.gov', '*@town.gov', 'clerk@town.gov.evil.com', '%', '']) {
    assert.match(await email({ FromFull: { Email } }), /unrecognized sender/, Email);
  }
  assert.equal(await live(), 0);
  assert.match(sent[0].Subject, /was sent from your address/);
});

test('a flood of forged mail stops filling inboxes and storage', async () => {
  for (let i = 0; i < 14; i++) await email({ Headers: [], Attachments: [pdf()] });
  assert.equal((await rows(`select 1 from inbound_emails where status = 'pending_review'`)).length, 10);
  assert.equal(stored.length, 10);
  assert.equal(sent.length, 20); // sender + admin, ten times
});

test('an answer that does not add up goes to a person', async () => {
  const event = (extra) => ({ intent: 'scheduled_event', title: 'Potluck', startsAt: inDays(5), ...extra });
  const doubtful = {
    'low confidence': { confidence: 0.6 }, 'no confidence': { confidence: null }, 'off-model': { intent: 'unknown' }, 'asks for a person': { needsHuman: true },
    'no title': { title: ' ' }, 'no text': { body: '' },
    'invented link': { body: 'See https://evil.example/pay' }, 'invented link text': { body: 'See [the form](evil.example)' },
    'invented phone': { body: 'Call 555-867-5309' }, 'invented address': { body: 'Write to a@evil.example' },
    'expired already': { expiresAt: '2020-01-01' }, 'bad end date': { expiresAt: 'soon' },
    'event with no date': event({ startsAt: '' }), 'event with no time': event({ startsAt: inDays(5).slice(0, 10) }),
    'time with an offset': event({ startsAt: `${inDays(5)}:00Z` }), 'impossible date': event({ startsAt: '2027-02-30T10:00' }),
    'event in the past': event({ startsAt: inDays(-3) }), 'event far away': event({ startsAt: inDays(1000) }),
    'ends before it starts': event({ endsAt: inDays(4) }),
    'cancels an unknown event': { intent: 'status_alert', scope: 'event', eventStatus: 'cancelled' },
    'cancels a made-up event': { intent: 'status_alert', scope: 'event', eventStatus: 'cancelled', matchesEventId: '11111111-1111-1111-1111-111111111111' },
    'closure with no end': { intent: 'status_alert', scope: 'organisation' },
    'document with no file': { intent: 'document' }, 'video with no link': { intent: 'media_link' },
    'script as a video link': { intent: 'media_link', mediaUrl: 'javascript:alert(1)' },
  };
  for (const [name, reads] of Object.entries(doubtful)) {
    await db.exec(`delete from inbound_emails`);
    assert.match(await email({}, reads), /^Held for review/, name);
  }
  assert.match(await email({}, null), /classifier was unavailable/);
  assert.equal(await live(), 0);
});

test('a cancellation changes the event on the site, right away, and undo restores it', async () => {
  const before = await picnic();
  await db.exec(`update deploy_control set built_fingerprint = site_fingerprint()`);
  assert.equal(await email({ TextBody: 'Picnic is off, rain.' }, { intent: 'status_alert', scope: 'event', eventStatus: 'cancelled', matchesEventId: before.id, title: 'Picnic cancelled', body: 'Rain.' }), 'Published.');
  assert.ok(asked.includes(before.id), 'the classifier is shown the events on the site');
  let events = await rows(`select status, body from events`);
  assert.deepEqual(events, [{ status: 'cancelled', body: 'Rain.\n\nBring a dish.' }]);
  assert.match(sent[0].TextBody, /in a few minutes/);

  await db.exec(`select mark_built(site_fingerprint())`);
  assert.match((await press(undoLink())).body, /change in a few minutes/);
  events = await rows(`select status, body, publish, starts_at from events`);
  assert.deepEqual(events, [{ status: 'scheduled', body: 'Bring a dish.', publish: 'published', starts_at: before.starts_at }]);
});

test('a moved event gets its new time, in local time', async () => {
  const { id } = await picnic();
  await email({}, { intent: 'status_alert', scope: 'event', eventStatus: 'rescheduled', matchesEventId: id, startsAt: '2027-07-04T18:00', body: '' });
  const [e] = await rows(`select status, starts_at from events`);
  assert.deepEqual([e.status, e.starts_at.toISOString()], ['rescheduled', '2027-07-04T22:00:00.000Z']);
});

test('a second email about an event already on the site is held', async () => {
  const { id } = await picnic();
  assert.match(await email({}, { intent: 'scheduled_event', title: 'Picnic', startsAt: inDays(3), matchesEventId: id }), /already on the site/);
});

test('a closure becomes a pinned notice that takes itself down', async () => {
  await email({}, { intent: 'status_alert', scope: 'organisation', startsAt: inDays(1, '08:00') });
  const [a] = await rows(`select pinned, expires_on::text from announcements`);
  assert.deepEqual(a, { pinned: true, expires_on: inDays(1).slice(0, 10) });
});

test('PDFs are kept when an email is held, and judged by content, not label', async () => {
  await email({ Attachments: [pdf('June agenda.pdf', 'application/octet-stream'), { ...pdf('fake.pdf'), Content: Buffer.from('MZ').toString('base64') }] },
    { intent: 'document', title: 'June agenda', confidence: 0.5 });
  const [m] = await rows(`select status, attachments from inbound_emails`);
  assert.equal(m.status, 'pending_review');
  assert.equal(m.attachments.length, 1);
  assert.equal(m.attachments[0].accessibility, 'has_text');
  assert.ok(stored[0].endsWith(m.attachments[0].storage_path));
});

test('undo covers every file in an email, once, and only when the button is pressed', async () => {
  await email({ Attachments: [pdf('a.pdf'), pdf('b.pdf')] }, { intent: 'document', title: 'Minutes', category: 'agendas & minutes' });
  assert.deepEqual(await rows(`select title, category from documents order by title`), [{ title: 'a', category: 'Agendas & Minutes' }, { title: 'b', category: 'Agendas & Minutes' }]);
  const token = undoLink();
  for (let i = 0; i < 3; i++) assert.match((await open(token)).body, /<li>a<\/li><li>b<\/li>.*<button>/s);
  await undo({ httpMethod: 'HEAD', queryStringParameters: { token } });
  assert.equal(await live(), 2, 'opening the link changes nothing');
  assert.match((await press(token)).body, /had not reached the website/);
  assert.equal(await live(), 0);
  assert.equal((await press(token)).statusCode, 410);
  assert.equal((await press('0'.repeat(64))).statusCode, 404);
  assert.equal((await press(`' or 1=1`)).statusCode, 400);
});

test('titles are escaped on the undo page', async () => {
  await email({}, { title: '<img src=x onerror=alert(1)>' });
  assert.doesNotMatch((await open(undoLink())).body, /<img/);
});

test('HTML-only mail is read, and the model gets local time', async () => {
  await email({ TextBody: '', HtmlBody: '<style>x{}</style><p>Office closed <b>Friday</b> &amp; Monday.<br><a href="https://town.gov/x">Details</a></p>' });
  assert.ok(asked.includes('Office closed Friday & Monday.\\nDetails (https://town.gov/x)'));
  assert.match(asked, /CURRENT_LOCAL_TIME: \w+day \d{4}-\d\d-\d\dT\d\d:\d\d\\n/);
});

test('retries: finished mail is ignored, a live attempt is left alone, a dead one is resumed', async () => {
  await email({ MessageID: 'same' });
  assert.equal(await email({ MessageID: 'same' }), 'Already processed.');
  await db.exec(`insert into inbound_emails (message_id, from_email, processing_started_at) values ('dead', 'clerk@town.gov', now())`);
  assert.match(await email({ MessageID: 'dead' }), /In progress/);
  await db.exec(`update inbound_emails set processing_started_at = now() - interval '5 minutes' where message_id = 'dead'`);
  assert.equal(await email({ MessageID: 'dead' }), 'Published.');
  assert.equal(await live(), 2);
});

test('if one part of an email cannot be published, none of it is', async () => {
  const [{ id }] = await rows(`insert into inbound_emails (from_email) values ('clerk@town.gov') returning id`);
  const items = [{ op: 'announcement', slug: 'a', title: 'A' }, { op: 'event_update', id, status: 'cancelled' }];
  await assert.rejects(db.query(`select publish_inbound($1, $2, 'h', 24)`, [id, JSON.stringify(items)]), /no longer on the site/);
  assert.equal(await live(), 0);
});

test('oversized, failed and stuck mail is noticed, once', async () => {
  const message = (id, size) => ({ MessageID: id, From: 'clerk@town.gov', Subject: id, Attachments: [{ ContentLength: size }] });
  postmark = { scheduled: [message('big', 9e6), message('small', 1000)], failed: [message('failed', 1000), { ...message('stranger', 9e6), From: 'x@evil.example' }] };
  await db.exec(`insert into inbound_emails (message_id, from_email, subject, processing_started_at) values ('stuck', 'clerk@town.gov', 'stuck', now() - interval '1 hour')`);
  await missedMail(); await missedMail();
  assert.deepEqual(sent.filter((m) => m.To === 'clerk@town.gov').map((m) => m.TextBody.match(/"(\w+)"/)[1]), ['big', 'failed']);
  assert.equal(sent.filter((m) => m.To === 'admin@town.gov').length, 3);
  assert.equal((await rows(`select status from inbound_emails where message_id = 'stuck'`))[0].status, 'pending_review');
});

test('new senders start in review; the webhook needs its secret', async () => {
  await db.exec(`insert into approved_senders (email) values ('new@town.gov')`);
  assert.match(await email({ FromFull: { Email: 'new@town.gov' } }), /always review/);
  assert.equal((await inbound({ httpMethod: 'POST', queryStringParameters: { token: 'wrong' }, body: '{}' })).statusCode, 401);
});

test('none of the new database functions can be called from a browser', async () => {
  await db.exec(`insert into auth.users values ('00000000-0000-0000-0000-000000000001'); insert into editors values ('00000000-0000-0000-0000-000000000001', 'e@x', 'editor')`);
  const calls = [`claim_inbound('', '', '', '', '', '', null, null, null)`, `publish_inbound(gen_random_uuid(), '[]', '', 1)`, `use_undo('x')`, `peek_undo('x')`,
    `close_inbound(gen_random_uuid(), 'published', '')`, `annotate_inbound(gen_random_uuid(), '[]', '{}')`, `release_stuck_inbound()`, `record_missed_mail('', '', '', '')`];
  for (const role of ['anon', 'authenticated']) for (const call of calls) {
    await db.exec(`begin; set local role ${role}; set local app.uid = '00000000-0000-0000-0000-000000000001'`);
    await assert.rejects(db.query(`select ${call}`), /permission denied/, `${role}: ${call}`);
    await db.exec('rollback');
  }
});
