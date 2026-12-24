-- mail-first-cms: batched deployments
--
-- Replaces the "every publish triggers a rebuild, at most one a minute" trigger
-- from 0003. Hosts such as Netlify can charge per production deploy, and the old
-- debounce silently DROPPED any change made inside its window.
--
-- How it works now:
--   * site_fingerprint() hashes exactly what a visitor would see right now:
--     published rows, minus expired notices and not-yet-due ones, plus whether
--     each event is over.
--   * A scheduled check runs every 5 minutes. When a batch time passes, it asks
--     for ONE deploy, and only if the fingerprint differs from the last build.
--   * So: ten edits cost one deploy; publish-then-undo before the batch costs
--     none; a notice expiring costs one; a quiet day costs none.
--   * Urgent changes (undo of something already live, a cancellation, or
--     "Publish now" in Studio) skip the wait.

begin;

create extension if not exists pg_cron;

-- The old per-row triggers are no longer needed: nothing is lost by not reacting
-- to an edit, because the next check compares the whole visible site.
do $$
declare t text;
begin
  foreach t in array array['announcements','events','documents','groups','faqs'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_deploy', t);
  end loop;
end $$;
drop function if exists public.trigger_deploy();

alter table public.deploy_control
  add column if not exists timezone          text   not null default 'America/New_York',
  add column if not exists batch_times       time[] not null default '{17:00}',
  add column if not exists monthly_limit     int    default 16,  -- null = no limit
  add column if not exists last_checked_at   timestamptz not null default now(),
  add column if not exists built_fingerprint text;
alter table public.deploy_control drop column if exists debounce_seconds;

-- One row per production deploy, so Studio can show usage and the limit can hold.
create table if not exists public.deploy_log (
  id           bigint generated always as identity primary key,
  requested_at timestamptz not null default now(),
  built_at     timestamptz,
  reason       text not null check (reason in ('batch', 'urgent', 'manual', 'code'))
);
create index if not exists deploy_log_requested_idx on public.deploy_log (requested_at);
alter table public.deploy_log enable row level security; -- no direct anon/auth access

-- ---------------------------------------------------------------------------
-- What a visitor would see at p_now, as one hash. Only rendered columns count,
-- so a no-op save does not cost a deploy. documents.storage_path is left out on
-- purpose: the file link is resolved on request, so replacing a PDF needs none.
-- Keep the date rules here in step with src/lib/format.ts.
-- ---------------------------------------------------------------------------
create or replace function public.site_fingerprint(p_now timestamptz default now())
returns text
language sql
stable
security definer
set search_path = public
as $$
  with d as (
    select (p_now at time zone (select timezone from deploy_control where id = 1))::date as today
  ), visible as (
    select 'a' as k, slug, jsonb_build_array(title, body, publish_date, pinned) as v
      from announcements, d
     where status = 'published'
       and (expires_on is null or expires_on >= d.today)
       and (publish_date is null or publish_date <= d.today)
    union all
    select 'e', slug, jsonb_build_array(title, body, extract(epoch from starts_at),
             extract(epoch from ends_at), location, status, media_url, starts_at < p_now)
      from events where publish = 'published'
    union all
    select 'd', slug, jsonb_build_array(title, category, adopted_on, accessibility_checked)
      from documents where status = 'published'
    union all
    select 'g', slug, jsonb_build_array(name, description, schedule, contact_name, contact_email, sort_order)
      from groups where status = 'published'
    union all
    select 'f', slug, jsonb_build_array(question, answer, sort_order)
      from faqs where status = 'published'
  )
  select md5(coalesce(string_agg(k || slug || v::text, '|' order by k, slug), '')) from visible;
$$;

-- Deploys logged in the current calendar month, in the site's timezone.
create or replace function public._deploys_this_month(p_now timestamptz)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::int
    from deploy_log l, deploy_control c
   where c.id = 1
     and date_trunc('month', l.requested_at at time zone c.timezone)
       = date_trunc('month', p_now at time zone c.timezone);
$$;

-- The next batch time strictly after p_after.
create or replace function public._next_batch(p_after timestamptz)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select min(slot) from (
    select (((p_after at time zone c.timezone)::date + n) + b) at time zone c.timezone as slot
      from deploy_control c, unnest(c.batch_times) b, generate_series(0, 1) n
     where c.id = 1
  ) s where slot > p_after;
$$;

-- ---------------------------------------------------------------------------
-- The only place that calls the build hook. The row lock serialises callers.
-- ---------------------------------------------------------------------------
create or replace function public._send_deploy(p_reason text, p_force boolean, p_now timestamptz)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  dc public.deploy_control;
  fp text;
begin
  select * into dc from public.deploy_control where id = 1 for update;
  if coalesce(dc.hook_url, '') = '' then return 'not_configured'; end if;

  fp := public.site_fingerprint(p_now);
  if not p_force and fp is not distinct from dc.built_fingerprint then
    return 'nothing_to_publish';
  end if;
  if p_reason = 'batch' and dc.monthly_limit is not null
     and public._deploys_this_month(p_now) >= dc.monthly_limit then
    return 'monthly_limit';
  end if;

  perform net.http_post(url => dc.hook_url, body => '{}'::jsonb);
  insert into public.deploy_log (requested_at, reason) values (p_now, p_reason);
  update public.deploy_control
     set last_triggered_at = p_now, built_fingerprint = fp where id = 1;
  return 'triggered';
end;
$$;

-- Runs every 5 minutes. Does nothing until a batch time has passed.
create or replace function public.run_deploy_batch(p_now timestamptz default now())
returns text
language plpgsql
security definer
set search_path = public
as $$
declare due timestamptz;
begin
  select public._next_batch(last_checked_at) into due from public.deploy_control where id = 1;
  if due is null or due > p_now then return 'not_due'; end if;
  update public.deploy_control set last_checked_at = p_now where id = 1;
  return public._send_deploy('batch', false, p_now);
end;
$$;

-- Service role only: undo of a live item, and cancellations that arrive by email.
-- For an undo, p_published_at is when the item was published: if no build has run
-- since, it never reached visitors, so there is nothing to rush.
create or replace function public.request_urgent_deploy(p_published_at timestamptz default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_published_at is not null and not exists (
    select 1 from public.deploy_log where coalesce(built_at, requested_at) >= p_published_at
  ) then
    return 'not_live_yet';
  end if;
  return public._send_deploy('urgent', false, now());
end;
$$;

-- Studio's "Publish now". p_force rebuilds even when nothing changed.
drop function if exists public.request_deploy();
create or replace function public.request_deploy(p_force boolean default false)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_editor() then raise exception 'not authorized'; end if;
  return public._send_deploy('manual', p_force, now());
end;
$$;

-- What Studio and the email receipt show.
create or replace function public.deploy_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare dc public.deploy_control;
begin
  if not (public.is_editor() or coalesce(auth.role(), '') = 'service_role') then
    raise exception 'not authorized';
  end if;
  select * into dc from public.deploy_control where id = 1;
  return jsonb_build_object(
    'configured',    coalesce(dc.hook_url, '') <> '',
    'pending',       public.site_fingerprint(now()) is distinct from dc.built_fingerprint,
    'next_batch_at', public._next_batch(now()),
    'timezone',      dc.timezone,
    'used',          public._deploys_this_month(now()),
    'monthly_limit', dc.monthly_limit
  );
end;
$$;

-- Called by the production build after it has read the content. A code push
-- carries waiting content with it, so the next batch does not repeat the work.
create or replace function public.mark_built(p_fingerprint text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare waiting bigint;
begin
  update public.deploy_control set built_fingerprint = p_fingerprint where id = 1;
  select id into waiting from public.deploy_log
   where built_at is null and requested_at > now() - interval '1 hour'
   order by requested_at limit 1;
  if waiting is not null then
    update public.deploy_log set built_at = now() where id = waiting;
  else
    insert into public.deploy_log (built_at, reason) values (now(), 'code');
  end if;
end;
$$;

-- 0006 grants EXECUTE on functions to every API role, so close these explicitly.
revoke all on function
  public.site_fingerprint(timestamptz), public._deploys_this_month(timestamptz),
  public._next_batch(timestamptz), public._send_deploy(text, boolean, timestamptz),
  public.run_deploy_batch(timestamptz), public.request_urgent_deploy(timestamptz),
  public.request_deploy(boolean), public.deploy_status(), public.mark_built(text)
from public, anon, authenticated;
grant execute on function
  public.site_fingerprint(timestamptz), public.request_urgent_deploy(timestamptz),
  public.deploy_status(), public.mark_built(text) to service_role;
grant execute on function public.request_deploy(boolean), public.deploy_status() to authenticated;
revoke all on table public.deploy_log from anon, authenticated;

select cron.schedule('cms-deploy-batch', '*/5 * * * *', 'select public.run_deploy_batch()');

commit;
