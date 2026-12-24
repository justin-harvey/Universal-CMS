// The real migrations in an in-memory Postgres. Only the parts Supabase provides
// (auth, storage, pg_net, pg_cron) are stood in for.
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const DIR = new URL('../supabase/migrations/', import.meta.url);

export async function freshDatabase() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select current_setting('app.role', true) $$;
    grant usage on schema auth to anon, authenticated, service_role;
    create schema storage; create table storage.buckets (id text primary key, name text, public boolean);
    create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);
    alter table storage.objects enable row level security; grant usage on schema storage to anon, authenticated;
    grant all on storage.objects to anon, authenticated;
    create schema net; create table net.calls (id serial);
    create function net.http_post(url text, body jsonb) returns bigint language sql as $$ insert into net.calls default values; select 1::bigint $$;
    create schema cron; create function cron.schedule(text, text, text) returns bigint language sql as $$ select 1::bigint $$;`);
  for (const file of (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(new URL(file, DIR), 'utf8')).replace(/create extension[^;]*;/g, ''));
  }
  return db;
}
