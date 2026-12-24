-- mail-first-cms: safe email publishing
--
-- Moves the steps that must not half-happen into single transactions, called by
-- the email functions with the service role:
--   claim_inbound    exact sender match, record the email, one worker at a time,
--                    and pick up again if an earlier attempt stopped partway
--   publish_inbound  create or update content + close the email + mint the undo
--   peek_undo / use_undo   show, then perform, an undo covering every change
-- Undo remembers what each change replaced, so undoing a cancellation puts the
-- event back as it was.

begin;

-- ── senders: stored in one form, matched exactly ────────────────────────────
create or replace function public._normalise_sender()
returns trigger language plpgsql as $$
begin
  new.email := lower(trim(new.email));
  return new;
end;
$$;
drop trigger if exists approved_senders_normalise on public.approved_senders;
create trigger approved_senders_normalise before insert or update on public.approved_senders
  for each row execute function public._normalise_sender();
update public.approved_senders set email = email where email <> lower(trim(email));

-- New senders start in review. Turn "can publish" on once their mail is reliable.
alter table public.approved_senders alter column can_publish set default false;

alter table public.inbound_emails add column if not exists processing_started_at timestamptz;
-- [{table, id, set: {column: previous value}}]; null on links made before this migration.
alter table public.undo_tokens add column if not exists targets jsonb;

create or replace function public.claim_inbound(
  p_message_id text, p_from text, p_from_name text, p_to text, p_subject text,
  p_text text, p_spf boolean, p_verified boolean, p_attachments jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  sender public.approved_senders;
  mail   public.inbound_emails;
begin
  select * into sender from approved_senders where email = lower(trim(p_from)) and enabled;
  if not found then return jsonb_build_object('state', 'unknown_sender'); end if;

  insert into inbound_emails (message_id, from_email, from_name, to_alias, subject, raw_text,
                              spf_pass, dkim_pass, attachments, processing_started_at)
  values (nullif(p_message_id, ''), lower(trim(p_from)), coalesce(p_from_name, ''), coalesce(p_to, ''),
          coalesce(p_subject, ''), coalesce(p_text, ''), p_spf, p_verified, coalesce(p_attachments, '[]'), now())
  on conflict (message_id) where message_id is not null do nothing
  returning * into mail;

  if not found then
    select * into mail from inbound_emails where message_id = p_message_id for update;
    if mail.status <> 'received' then return jsonb_build_object('state', 'done'); end if;
    if mail.processing_started_at > now() - interval '3 minutes' then
      return jsonb_build_object('state', 'busy');
    end if;
    update inbound_emails set processing_started_at = now() where id = mail.id;
  end if;

  return jsonb_build_object(
    'state', 'claimed', 'id', mail.id, 'can_publish', sender.can_publish,
    'published_last_hour', (select count(*) from undo_tokens where created_at > now() - interval '1 hour'),
    'held_last_hour', (select count(*) from inbound_emails
                        where status = 'pending_review' and created_at > now() - interval '1 hour'),
    -- What a "that's cancelled" email could be about.
    'events', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'starts_at', starts_at)
                                         order by starts_at), '[]')
                 from (select id, title, starts_at from events
                        where publish = 'published' and status <> 'cancelled' and starts_at > now() - interval '6 hours'
                        order by starts_at limit 60) e)
  );
end;
$$;

create or replace function public.annotate_inbound(p_id uuid, p_attachments jsonb, p_classification jsonb)
returns void
language sql
security definer
set search_path = public
as $$
  update inbound_emails set
    attachments     = coalesce(p_attachments, attachments),
    classifier_json = coalesce(p_classification, classifier_json),
    intent          = coalesce((p_classification ->> 'intent')::email_intent, intent),
    confidence      = coalesce(least(1, greatest(0, (p_classification ->> 'confidence')::numeric)), confidence)
  where id = p_id;
$$;

create or replace function public.close_inbound(p_id uuid, p_status inbound_status, p_reason text)
returns void
language sql
security definer
set search_path = public
as $$ update inbound_emails set status = p_status, reject_reason = coalesce(p_reason, '')
       where id = p_id and status = 'received'; $$;

-- ---------------------------------------------------------------------------
-- p_items: what to change, already checked by src/lib/inbound.ts
--   {op: "announcement", slug, title, body, publish_date, expires_on, pinned}
--   {op: "event", slug, title, body, starts_at, ends_at, location, status, media_url}
--   {op: "document", slug, title, category, storage_path, accessibility}
--   {op: "event_update", id, status, starts_at, ends_at, note}
-- All of it lands, or none does.
-- ---------------------------------------------------------------------------
create or replace function public.publish_inbound(
  p_id uuid, p_items jsonb, p_undo_hash text, p_undo_hours numeric
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  item    jsonb;
  old     public.events;
  new_id  uuid;
  targets jsonb := '[]';
begin
  perform 1 from inbound_emails where id = p_id and status = 'received' for update;
  if not found then raise exception 'email already handled'; end if;
  if coalesce(jsonb_array_length(p_items), 0) = 0 then raise exception 'nothing to publish'; end if;

  for item in select * from jsonb_array_elements(p_items) loop
    case item ->> 'op'
    when 'announcement' then
      insert into announcements (slug, title, body, publish_date, expires_on, pinned, status, source)
      values (item ->> 'slug', item ->> 'title', coalesce(item ->> 'body', ''), (item ->> 'publish_date')::date,
              (item ->> 'expires_on')::date, coalesce((item ->> 'pinned')::boolean, false), 'published', 'email')
      returning id into new_id;
      targets := targets || jsonb_build_object('table', 'announcements', 'id', new_id, 'set', '{"status": "draft"}'::jsonb);
    when 'event' then
      insert into events (slug, title, body, starts_at, ends_at, location, status, media_url, publish, source)
      values (item ->> 'slug', item ->> 'title', coalesce(item ->> 'body', ''), (item ->> 'starts_at')::timestamptz,
              (item ->> 'ends_at')::timestamptz, coalesce(item ->> 'location', ''),
              coalesce(item ->> 'status', 'scheduled')::event_status, coalesce(item ->> 'media_url', ''), 'published', 'email')
      returning id into new_id;
      targets := targets || jsonb_build_object('table', 'events', 'id', new_id, 'set', '{"publish": "draft"}'::jsonb);
    when 'document' then
      insert into documents (slug, title, category, storage_path, accessibility_checked, status, source)
      values (item ->> 'slug', item ->> 'title', coalesce(item ->> 'category', ''), item ->> 'storage_path',
              coalesce(item ->> 'accessibility', 'not_checked'), 'published', 'email')
      returning id into new_id;
      targets := targets || jsonb_build_object('table', 'documents', 'id', new_id, 'set', '{"status": "draft"}'::jsonb);
    when 'event_update' then
      select * into old from events where id = (item ->> 'id')::uuid and publish = 'published' for update;
      if not found then raise exception 'event no longer on the site'; end if;
      update events set
        status    = (item ->> 'status')::event_status,
        starts_at = coalesce((item ->> 'starts_at')::timestamptz, starts_at),
        ends_at   = case when item ->> 'starts_at' is null then ends_at else (item ->> 'ends_at')::timestamptz end,
        body      = trim(both E'\n' from concat_ws(E'\n\n', nullif(item ->> 'note', ''), nullif(body, '')))
      where id = old.id;
      new_id := old.id;
      targets := targets || jsonb_build_object('table', 'events', 'id', old.id, 'set', jsonb_build_object(
        'status', old.status, 'starts_at', old.starts_at, 'ends_at', old.ends_at, 'body', old.body));
    else
      raise exception 'unknown change: %', item ->> 'op';
    end case;
  end loop;

  update inbound_emails set status = 'published', reject_reason = '',
         target_table = targets -> 0 ->> 'table', target_id = (targets -> 0 ->> 'id')::uuid
   where id = p_id;
  insert into undo_tokens (token_hash, inbound_id, target_table, target_id, targets, expires_at)
  values (p_undo_hash, p_id, targets -> 0 ->> 'table', (targets -> 0 ->> 'id')::uuid, targets,
          now() + make_interval(secs => (p_undo_hours * 3600)::double precision));
end;
$$;

-- ── undo ─────────────────────────────────────────────────────────────────────
create or replace function public._undo_targets(t public.undo_tokens)
returns jsonb language sql immutable as $$
  select coalesce(t.targets, jsonb_build_array(jsonb_build_object('table', t.target_table, 'id', t.target_id,
    'set', case t.target_table when 'events' then '{"publish": "draft"}'::jsonb else '{"status": "draft"}'::jsonb end)));
$$;
create or replace function public._undo_state(t public.undo_tokens)
returns text language sql stable as $$
  select case when t.id is null then 'unknown' when t.used_at is not null then 'used'
              when t.expires_at < now() then 'expired' else 'ready' end;
$$;

-- Changes nothing: safe for a mail scanner to trigger.
create or replace function public.peek_undo(p_hash text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare t public.undo_tokens; names jsonb;
begin
  select * into t from undo_tokens where token_hash = p_hash;
  if _undo_state(t) <> 'ready' then return jsonb_build_object('state', _undo_state(t)); end if;
  select coalesce(jsonb_agg(coalesce(a.title, e.title, d.title) order by n), '[]') into names
    from jsonb_array_elements(_undo_targets(t)) with ordinality as items(x, n)
    left join announcements a on x ->> 'table' = 'announcements' and a.id = (x ->> 'id')::uuid
    left join events e        on x ->> 'table' = 'events'        and e.id = (x ->> 'id')::uuid
    left join documents d     on x ->> 'table' = 'documents'     and d.id = (x ->> 'id')::uuid
   where coalesce(a.title, e.title, d.title) is not null;
  return jsonb_build_object('state', 'ready', 'titles', names);
end;
$$;

create or replace function public.use_undo(p_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare t public.undo_tokens; x jsonb; s jsonb;
begin
  select * into t from undo_tokens where token_hash = p_hash for update;
  if _undo_state(t) <> 'ready' then return jsonb_build_object('state', _undo_state(t)); end if;

  for x in select * from jsonb_array_elements(_undo_targets(t)) loop
    s := x -> 'set';
    case x ->> 'table'
    when 'announcements' then
      update announcements set status = (s ->> 'status')::content_status where id = (x ->> 'id')::uuid;
    when 'documents' then
      update documents set status = (s ->> 'status')::content_status where id = (x ->> 'id')::uuid;
    when 'events' then
      update events set
        publish   = coalesce((s ->> 'publish')::content_status, publish),
        status    = coalesce((s ->> 'status')::event_status, status),
        starts_at = coalesce((s ->> 'starts_at')::timestamptz, starts_at),
        ends_at   = case when s ? 'ends_at' then (s ->> 'ends_at')::timestamptz else ends_at end,
        body      = coalesce(s ->> 'body', body)
      where id = (x ->> 'id')::uuid;
    else raise exception 'cannot undo a change to %', x ->> 'table';
    end case;
  end loop;

  update undo_tokens set used_at = now() where id = t.id;
  update inbound_emails set status = 'undone' where id = t.inbound_id;
  return jsonb_build_object('state', 'undone', 'published_at', t.created_at);
end;
$$;

-- ── mail that never got through ─────────────────────────────────────────────
-- Emails whose processing stopped partway and was not retried: hand them to a person.
create or replace function public.release_stuck_inbound()
returns jsonb
language sql
security definer
set search_path = public
as $$
  with stuck as (
    update inbound_emails set status = 'pending_review', reject_reason = 'processing stopped partway'
     where status = 'received' and coalesce(processing_started_at, created_at) < now() - interval '15 minutes'
    returning from_email, subject
  ) select coalesce(jsonb_agg(to_jsonb(stuck)), '[]') from stuck;
$$;

-- An email the mail service could not deliver to us. True the first time only,
-- and only for approved senders, so nobody is told twice.
create or replace function public.record_missed_mail(p_message_id text, p_from text, p_subject text, p_reason text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from approved_senders where email = lower(trim(p_from)) and enabled) then return false; end if;
  insert into inbound_emails (message_id, from_email, subject, status, reject_reason)
  values (p_message_id, lower(trim(p_from)), coalesce(p_subject, ''), 'rejected', p_reason)
  on conflict (message_id) where message_id is not null do nothing;
  return found;
end;
$$;

revoke all on function
  public._normalise_sender(), public._undo_targets(public.undo_tokens), public._undo_state(public.undo_tokens),
  public.claim_inbound(text, text, text, text, text, text, boolean, boolean, jsonb),
  public.annotate_inbound(uuid, jsonb, jsonb), public.close_inbound(uuid, inbound_status, text),
  public.publish_inbound(uuid, jsonb, text, numeric), public.peek_undo(text), public.use_undo(text),
  public.release_stuck_inbound(), public.record_missed_mail(text, text, text, text)
from public, anon, authenticated;
grant execute on function
  public.claim_inbound(text, text, text, text, text, text, boolean, boolean, jsonb),
  public.annotate_inbound(uuid, jsonb, jsonb), public.close_inbound(uuid, inbound_status, text),
  public.publish_inbound(uuid, jsonb, text, numeric), public.peek_undo(text), public.use_undo(text),
  public.release_stuck_inbound(), public.record_missed_mail(text, text, text, text)
to service_role;

commit;
