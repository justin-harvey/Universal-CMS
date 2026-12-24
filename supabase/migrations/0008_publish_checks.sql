-- mail-first-cms: content checks and deploy outcome
--
--   * A document cannot be published without a file or a fallback link.
--   * The production build saves the content problems it found (a mistyped link, a
--     missing image). They are shown in Studio and never block a deploy.
--   * Netlify reports whether each deploy worked. A failed one is shown in
--     Studio, and its content counts as still waiting to be published.

begin;

-- NOT VALID: existing rows are left alone, every new save is checked.
alter table public.documents drop constraint if exists documents_published_has_file;
alter table public.documents add constraint documents_published_has_file
  check (status <> 'published' or storage_path <> '' or legacy_url <> '') not valid;

alter table public.deploy_control
  add column if not exists live_fingerprint text,   -- the last build that really went live
  add column if not exists last_error       text,   -- null once a deploy succeeds
  add column if not exists content_problems jsonb not null default '[]';
alter table public.deploy_log add column if not exists succeeded boolean; -- null = still building

create or replace function public.save_content_problems(p_problems jsonb)
returns void
language sql
security definer
set search_path = public
as $$ update public.deploy_control set content_problems = coalesce(p_problems, '[]') where id = 1; $$;

create or replace function public.finish_deploy(p_ok boolean, p_error text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.deploy_log set succeeded = p_ok
   where id = (select id from public.deploy_log
                where succeeded is null and requested_at > now() - interval '1 hour'
                order by requested_at limit 1);
  if p_ok then
    update public.deploy_control
       set live_fingerprint = built_fingerprint, last_error = null where id = 1;
  else
    -- The old site is still up, so go back to comparing against it. The next
    -- batch then tries again, within the monthly limit.
    update public.deploy_control
       set built_fingerprint = live_fingerprint,
           last_error = coalesce(nullif(p_error, ''), 'Unknown error') where id = 1;
  end if;
end;
$$;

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
    'building',      exists (select 1 from public.deploy_log
                              where succeeded is null and requested_at > now() - interval '15 minutes'),
    'last_error',    dc.last_error,
    'problems',      dc.content_problems,
    'next_batch_at', public._next_batch(now()),
    'timezone',      dc.timezone,
    'used',          public._deploys_this_month(now()),
    'monthly_limit', dc.monthly_limit
  );
end;
$$;

revoke all on function public.save_content_problems(jsonb), public.finish_deploy(boolean, text)
  from public, anon, authenticated;
grant execute on function public.save_content_problems(jsonb), public.finish_deploy(boolean, text)
  to service_role;

commit;
