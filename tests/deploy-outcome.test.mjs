import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const out = await build({ entryPoints: ['netlify/functions/deploy-outcome.ts'], bundle: true, write: false, format: 'cjs', platform: 'node' });
const mod = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
const handler = mod.exports.default;
Object.assign(process.env, { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k', POSTMARK_SERVER_TOKEN: 'p', MAIL_FROM: 'a@b.c', ADMIN_NOTIFY_ADDRESS: 'admin@b.c' });
let calls;
globalThis.fetch = async (input, init = {}) => {
  calls.push([String(input.url || input).split('/').pop(), JSON.parse(init.body)]);
  return new Response('null', { headers: { 'content-type': 'application/json' } });
};
const send = async (name, deploy) => { calls = []; await handler[name]({ deploy, site: { name: 's' } }); return calls; };

test('a failed production deploy is recorded and emailed', async () => {
  const [rpc, mail] = await send('deployFailed', { context: 'production', errorMessage: 'Build script returned 1' });
  assert.deepEqual(rpc, ['finish_deploy', { p_ok: false, p_error: 'Build script returned 1' }]);
  assert.equal(mail[1].To, 'admin@b.c');
  assert.match(mail[1].TextBody, /previous version/);
});
test('skipped builds and previews raise no alarm', async () => {
  assert.equal((await send('deployFailed', { context: 'production', errorMessage: 'Canceled build due to no content change' })).length, 0);
  assert.equal((await send('deployFailed', { context: 'deploy-preview', errorMessage: 'x' })).length, 0);
  assert.equal((await send('deploySucceeded', { context: 'branch-deploy' })).length, 0);
});
test('a success is recorded without an email', async () => {
  assert.deepEqual(await send('deploySucceeded', { context: 'production' }), [['finish_deploy', { p_ok: true, p_error: null }]]);
});
