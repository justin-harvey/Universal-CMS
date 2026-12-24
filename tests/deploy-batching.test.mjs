// Runs the real migrations in an in-memory Postgres. Only the Supabase-provided
// parts (auth, pg_net, pg_cron) are stood in for.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = ['0001_init', '0002_collections', '0003_deploy_trigger', '0004_email_pipeline', '0006_grants', '0007_deploy_batching', '0008_publish_checks'];
const EDITOR = '00000000-0000-0000-0000-000000000001';
let db;

beforeEach(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select current_setting('app.role', true) $$;
    grant usage on schema auth to anon, authenticated, service_role;
    create schema net; create table net.calls (id serial);
    create function net.http_post(url text, body jsonb) returns bigint language sql as $$ insert into net.calls default values; select 1::bigint $$;
    create schema cron; create function cron.schedule(text, text, text) returns bigint language sql as $$ select 1::bigint $$;`);
  for (const m of MIGRATIONS) {
    const sql = await readFile(new URL(`../supabase/migrations/${m}.sql`, import.meta.url), 'utf8');
    await db.exec(sql.replace(/create extension[^;]*;/g, ''));
  }
  // Start: hook set, one batch a day at 5 PM Eastern (22:00 UTC in January), site already built.
  await db.exec(`
    insert into auth.users values ('${EDITOR}'); insert into editors (id, email, role) values ('${EDITOR}', 'e@x', 'editor');
    update deploy_control set hook_url = 'https://hook.test', last_checked_at = '2027-01-04 12:00Z',
      built_fingerprint = site_fingerprint('2027-01-04 12:00Z');`);
});

const val = async (sql) => Object.values((await db.query(sql)).rows[0])[0];
const deploys = async () => Number(await val('select count(*) from net.calls'));
const batch = (at) => val(`select run_deploy_batch('${at}')`);
const notice = (slug, extra = '') => db.exec(`insert into announcements (slug, title, status${extra && ', ' + extra.split('=')[0]}) values ('${slug}', '${slug}', 'published'${extra && `, '${extra.split('=')[1]}'`})`);

test('ten changes before the batch cost one deploy, and none is lost', async () => {
  for (let i = 0; i < 10; i++) await notice(`n${i}`);
  assert.equal(await batch('2027-01-04 21:55Z'), 'not_due');
  assert.equal(await deploys(), 0);
  assert.equal(await batch('2027-01-04 22:00Z'), 'triggered');
  assert.equal(await batch('2027-01-04 22:05Z'), 'not_due');
  assert.equal(await deploys(), 1);
});

test('a change made just after a batch goes out in the next one', async () => {
  await notice('a'); await batch('2027-01-04 22:00Z');
  await notice('b');
  assert.equal(await batch('2027-01-05 22:00Z'), 'triggered');
});

test('quiet days, no-op saves and publish-then-undo cost nothing', async () => {
  assert.equal(await batch('2027-01-04 22:00Z'), 'nothing_to_publish');
  await notice('a'); await db.exec(`update announcements set status = 'draft'`);
  assert.equal(await batch('2027-01-05 22:00Z'), 'nothing_to_publish');
  assert.equal(await deploys(), 0);
});

test('expiry and future dates trigger exactly one deploy each, on the right local day', async () => {
  await notice('ends', 'expires_on=2027-01-05'); await batch('2027-01-04 22:00Z');
  assert.equal(await batch('2027-01-05 22:00Z'), 'nothing_to_publish', 'still up on its last day');
  assert.equal(await batch('2027-01-06 22:00Z'), 'triggered', 'gone the day after');
  await notice('later', 'publish_date=2027-01-09');
  assert.equal(await batch('2027-01-08 22:00Z'), 'nothing_to_publish');
  assert.equal(await batch('2027-01-09 22:00Z'), 'triggered');
});

test('the monthly limit holds batches but not urgent changes, and resets', async () => {
  await db.exec(`update deploy_control set monthly_limit = 1`);
  await notice('a'); assert.equal(await batch('2027-01-04 22:00Z'), 'triggered');
  await notice('b'); assert.equal(await batch('2027-01-05 22:00Z'), 'monthly_limit');
  assert.equal(await batch('2027-02-01 22:00Z'), 'triggered');
  await notice('c'); assert.equal(await val('select request_urgent_deploy()'), 'triggered');
});

test('undo: free before the item is live, immediate once it is', async () => {
  await notice('other'); await notice('mine');
  assert.equal(await val(`select request_urgent_deploy(now())`), 'not_live_yet');
  assert.equal(await deploys(), 0);
  await db.exec(`select _send_deploy('batch', false, now())`);
  await db.exec(`update announcements set status = 'draft' where slug = 'mine'`);
  assert.equal(await val(`select request_urgent_deploy(now() - interval '1 minute')`), 'triggered');
});

test('a code push carries waiting content, so the next batch is skipped', async () => {
  await notice('a');
  await db.exec(`select mark_built(site_fingerprint('2027-01-04 12:00Z'))`);
  assert.equal(await batch('2027-01-04 22:00Z'), 'nothing_to_publish');
  assert.equal(await val('select reason from deploy_log'), 'code');
});

test('a hook-started build is counted once', async () => {
  await notice('a'); await db.exec(`select _send_deploy('manual', false, now())`);
  await db.exec(`select mark_built(site_fingerprint())`);
  assert.equal(Number(await val('select count(*) from deploy_log')), 1);
});

test('two batch times a day, across the clock change', async () => {
  await db.exec(`update deploy_control set batch_times = '{12:00,17:00}'`);
  assert.equal((await val(`select _next_batch('2027-03-13 22:00Z')`)).toISOString(), '2027-03-14T16:00:00.000Z');
});

test('access: editors can publish and read status; nobody else can', async () => {
  const as = async (role, uid, sql) => {
    await db.exec(`begin; set local role ${role}; set local app.uid = '${uid}'; set local app.role = '${role}';`);
    try { return await val(sql); } catch (e) { return `DENIED ${e.message}`; } finally { await db.exec('rollback'); }
  };
  await notice('a');
  assert.equal(await as('authenticated', EDITOR, 'select request_deploy()'), 'triggered');
  assert.equal((await as('authenticated', EDITOR, 'select deploy_status()')).pending, true);
  assert.equal((await as('service_role', '', 'select deploy_status()')).configured, true);
  const stranger = '00000000-0000-0000-0000-000000000009';
  for (const [role, uid, sql] of [
    ['authenticated', stranger, 'select request_deploy()'], ['authenticated', stranger, 'select deploy_status()'],
    ['authenticated', EDITOR, 'select request_urgent_deploy()'], ['authenticated', EDITOR, 'select run_deploy_batch()'],
    ['authenticated', EDITOR, `select mark_built('x')`], ['authenticated', EDITOR, `select finish_deploy(true)`], ['authenticated', EDITOR, `select save_content_problems('[]')`],
    ['authenticated', EDITOR, `select _send_deploy('batch', true, now())`],
    ['anon', '', 'select request_deploy()'], ['anon', '', 'select deploy_status()'], ['anon', '', 'select site_fingerprint()'],
  ]) assert.match(String(await as(role, uid, sql)), /^DENIED/, `${role}: ${sql}`);
});

test('a failed deploy keeps its content waiting, and a success clears the error', async () => {
  const read = async () => { await db.exec(`begin; set local app.role = 'service_role'`); const s = await val('select deploy_status()'); await db.exec('commit'); return s; };
  await db.exec(`update deploy_control set built_fingerprint = site_fingerprint(), live_fingerprint = site_fingerprint()`);
  await notice('a');
  await db.exec(`select _send_deploy('manual', false, now())`);
  assert.deepEqual([(await read()).building, (await read()).pending], [true, false]);
  await db.exec(`select finish_deploy(false, 'npm ERR!')`);
  let s = await read();
  assert.deepEqual([s.building, s.pending, s.last_error], [false, true, 'npm ERR!']);
  assert.equal(await val(`select _send_deploy('batch', false, now())`), 'triggered', 'the next batch tries again');
  await db.exec('select finish_deploy(true)');
  s = await read();
  assert.deepEqual([s.building, s.pending, s.last_error], [false, false, null]);
});

test('a failed code push with no new content is not retried', async () => {
  await db.exec(`update deploy_control set built_fingerprint = site_fingerprint(), live_fingerprint = site_fingerprint()`);
  await db.exec(`select mark_built(site_fingerprint()); select finish_deploy(false, 'x')`);
  assert.equal(await val(`select _send_deploy('batch', false, now())`), 'nothing_to_publish');
});

test('a document cannot be published without a file or a link', async () => {
  const add = (slug, cols, vals) => db.exec(`insert into documents (slug, title, status${cols}) values ('${slug}', 't', ${vals})`);
  await assert.rejects(add('a', '', `'published'`), /documents_published_has_file/);
  await add('b', '', `'draft'`);
  await add('c', ', storage_path', `'published', 'x.pdf'`);
  await add('d', ', legacy_url', `'published', 'https://x'`);
});
