// mail-first-cms: show or change when content is published (migration 0007)
//
//   npm run deploys                                    show the current schedule
//   npm run deploys -- --times 12:00,17:00             two batches a day
//   npm run deploys -- --timezone America/Chicago
//   npm run deploys -- --limit 16      (or --limit none)
//
// Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.

import { parseArgs } from 'node:util';
import { createClient } from '@supabase/supabase-js';

const fail = (m) => { console.error(m); process.exit(1); };
const { values } = parseArgs({ options: {
  times: { type: 'string' }, timezone: { type: 'string' }, limit: { type: 'string' },
} });

const patch = {};
if (values.times) {
  patch.batch_times = values.times.split(',').map((t) => t.trim());
  if (!patch.batch_times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) fail('--times must look like 09:00,17:00');
}
if (values.timezone) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: values.timezone }); } catch { fail(`Unknown timezone: ${values.timezone}`); }
  patch.timezone = values.timezone;
}
if (values.limit) {
  if (values.limit !== 'none' && !/^\d+$/.test(values.limit)) fail('--limit must be a whole number or none');
  patch.monthly_limit = values.limit === 'none' ? null : Number(values.limit);
}

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) fail('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env');
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

if (Object.keys(patch).length) {
  const { error } = await db.from('deploy_control').update(patch).eq('id', 1);
  if (error) fail(error.message);
}
const { data, error } = await db.from('deploy_control').select('batch_times, timezone, monthly_limit').eq('id', 1).single();
if (error) fail(error.message);
console.log(`Batches at ${data.batch_times.map((t) => t.slice(0, 5)).join(', ')} (${data.timezone}), at most ${data.monthly_limit ?? 'unlimited'} a month.`);
