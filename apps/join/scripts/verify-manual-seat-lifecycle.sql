-- Checks for 20260815060000 and 20261228030000: entries the host added by
-- hand (no account) through cancelling a whole gathering, being cancelled
-- by an edit, and having a held seat released.
-- Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-manual-seat-lifecycle.sql
\set ON_ERROR_STOP on
\set QUIET on
begin;

create temp table expectations (label text, actual text, expected text) on commit drop;
grant all on expectations to anon, authenticated;

create function pg_temp.attempt(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;
create function pg_temp.roster(p_event_id uuid) returns text language sql as $$
  select string_agg(coalesce(r.manual_display_name, u.display_name) || '=' || r.status, ', ' order by r.created_at, r.id)
  from public.registrations r left join public.users u on u.id = r.user_id
  where r.event_id = p_event_id
$$;
-- One gathering of 1 seat in the state the review describes: A (manual)
-- seated then removed, so W (manual) has the seat held; U1 waits; U2 signs
-- up afterwards and waits behind U1. Guests are users n and n+1.
-- Runs as the owner so it can space the rows out in time: inside one call
-- every row would otherwise share a timestamp and the queue order would be
-- decided by random ids.
create function pg_temp.line_up(p_slug text, p_first_guest integer) returns uuid
language plpgsql security definer as $$
declare
  v_host constant uuid := 'e0000000-0000-4000-8000-000000000000';
  v_event uuid;
  v_a uuid;
  v_step integer := 0;
  v_row record;
begin
  perform set_config('request.jwt.claim.sub', v_host::text, true);
  insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
  select id, v_host, p_slug, p_slug, 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 1, true
  from public.organizers where slug = 'r7-org'
  returning id into v_event;
  v_a := public.organizer_add_manual_participant(v_event, 'A', null, 'confirmed');
  perform public.organizer_add_manual_participant(v_event, 'W', null, 'waitlisted');
  perform set_config('request.jwt.claim.sub', 'e0000000-0000-4000-8000-' || lpad(p_first_guest::text, 12, '0'), true);
  perform public.register_for_event(v_event, p_slug || '-first');

  -- A, then W, then the first guest: one minute apart, all in the past.
  perform set_config('session_replication_role', 'replica', true);
  for v_row in
    select r.id from public.registrations r where r.event_id = v_event
    order by (r.manual_display_name = 'A') desc nulls last, (r.manual_display_name = 'W') desc nulls last
  loop
    update public.registrations
    set created_at = now() - interval '1 hour' + v_step * interval '1 minute',
        waitlisted_at = case when waitlisted_at is null then null else now() - interval '1 hour' + v_step * interval '1 minute' end
    where id = v_row.id;
    v_step := v_step + 1;
  end loop;
  perform set_config('session_replication_role', 'origin', true);

  perform set_config('request.jwt.claim.sub', v_host::text, true);
  perform public.organizer_remove_manual_participant(v_a);
  perform set_config('request.jwt.claim.sub', 'e0000000-0000-4000-8000-' || lpad((p_first_guest + 1)::text, 12, '0'), true);
  perform public.register_for_event(v_event, p_slug || '-second');
  perform set_config('request.jwt.claim.sub', v_host::text, true);
  return v_event;
end $$;

insert into auth.users (id)
select ('e0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(0, 20) n;
insert into public.users (id, email, display_name)
select ('e0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'r7-' || n || '@test.invalid', 'U' || n
from generate_series(0, 20) n;
\set host 'e0000000-0000-4000-8000-000000000000'
\set outsider 'e0000000-0000-4000-8000-000000000020'

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r7-org', 'R7 Org') \gset
select pg_temp.line_up('r7-cancel', 1) as cancel_id \gset
select pg_temp.line_up('r7-edit', 3) as edit_id \gset
select pg_temp.line_up('r7-release', 5) as release_id \gset
select pg_temp.line_up('r7-stale', 7) as stale_id \gset
reset role;
insert into expectations values
  ('the line-up: seat held for W, two guests waiting', pg_temp.roster(:'cancel_id'),
   'A=removed_by_organizer, W=pending_organizer_confirmation, U1=waitlisted, U2=waitlisted');

-- ---------------------------------------------------------------------------
-- 1. Cancelling the whole gathering. Add a confirmed manual guest and a
--    waitlisted manual guest too, so every kind of row is present.
-- ---------------------------------------------------------------------------
set local session_replication_role = replica;
update public.events set capacity = 2 where id = :'cancel_id';
set local session_replication_role = origin;
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_add_manual_participant(:'cancel_id', 'C', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'cancel_id', 'X', null, 'waitlisted') \gset
set local request.jwt.claim.sub = :'outsider';
insert into expectations values
  ('someone who is not the host cannot cancel the gathering',
   pg_temp.attempt(format('select public.cancel_event(%L)', :'cancel_id')), '42501');
set local request.jwt.claim.sub = :'host';
insert into expectations values
  ('the host can cancel a gathering that has entries without an account',
   pg_temp.attempt(format('select public.cancel_event(%L)', :'cancel_id')), 'ok');
reset role;
insert into expectations
select 'the gathering is cancelled and so is everyone, with nobody promoted on the way',
       (select status from public.events where id = :'cancel_id') || ': ' || pg_temp.roster(:'cancel_id'),
       'cancelled: A=removed_by_organizer, W=cancelled, U1=cancelled, U2=cancelled, C=cancelled, X=cancelled';
insert into expectations
select 'people with an account are told, once each', string_agg(u.display_name, ',' order by u.display_name), 'U1,U2'
from public.outbox_events o join public.users u on u.id = o.recipient_user_id
where o.event_id = :'cancel_id' and o.notification_kind = 'registration.event_cancelled';
insert into expectations
select 'nothing is queued without a recipient', count(*)::text, '0'
from public.outbox_events where event_id = :'cancel_id' and recipient_user_id is null;
insert into expectations
select 'every cancelled row is audited, account or not', count(*)::text, '5'
from public.audit_logs where event_id = :'cancel_id' and action = 'registration.event_cancelled';
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into expectations values
  ('cancelling again is harmless', pg_temp.attempt(format('select public.cancel_event(%L)', :'cancel_id')), 'ok');
reset role;
insert into expectations
select 'and tells nobody twice', count(*)::text, '2'
from public.outbox_events where event_id = :'cancel_id' and notification_kind = 'registration.event_cancelled';

-- ---------------------------------------------------------------------------
-- 2. The host cancels the held entry by editing it. The seat goes to the
--    next in line; doing it again, or removing afterwards, gives nothing more.
-- ---------------------------------------------------------------------------
select id as edit_w from public.registrations where event_id = :'edit_id' and manual_display_name = 'W' \gset
set local role authenticated;
set local request.jwt.claim.sub = :'outsider';
insert into expectations values
  ('someone who is not the host cannot edit',
   pg_temp.attempt(format('select public.organizer_edit_manual_participant(%L, null, null, ''cancelled'')', :'edit_w')), '42501');
set local request.jwt.claim.sub = :'host';
select public.organizer_edit_manual_participant(:'edit_w', null, null, 'cancelled');
reset role;
insert into expectations values
  ('cancelling a held entry by edit offers its seat to the next in line', pg_temp.roster(:'edit_id'),
   'A=removed_by_organizer, W=cancelled, U3=offered, U4=waitlisted');
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into expectations values
  ('the same edit again is accepted',
   pg_temp.attempt(format('select public.organizer_edit_manual_participant(%L, null, null, ''cancelled'')', :'edit_w')), 'ok'),
  ('a cancelled entry cannot then be marked removed',
   pg_temp.attempt(format('select public.organizer_edit_manual_participant(%L, null, null, ''removed_by_organizer'')', :'edit_w')), '23514');
insert into expectations values
  ('removing it afterwards does nothing', pg_temp.attempt(format('select public.organizer_remove_manual_participant(%L)', :'edit_w')), 'ok');
reset role;
insert into expectations values
  ('and none of that promotes a second person', pg_temp.roster(:'edit_id'),
   'A=removed_by_organizer, W=cancelled, U3=offered, U4=waitlisted');

-- Editing to removed_by_organizer frees the seat the same way; renaming does not.
select id as stale_w from public.registrations where event_id = :'stale_id' and manual_display_name = 'W' \gset
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_edit_manual_participant(:'stale_w', 'W2', '0900', null);
reset role;
insert into expectations values
  ('renaming a held entry changes nothing about seats', pg_temp.roster(:'stale_id'),
   'A=removed_by_organizer, W2=pending_organizer_confirmation, U7=waitlisted, U8=waitlisted');

-- ---------------------------------------------------------------------------
-- 3. Releasing a held seat, guarded against a stale page: it only works
--    while the seat is still awaiting the host.
-- ---------------------------------------------------------------------------
select id as release_w from public.registrations where event_id = :'release_id' and manual_display_name = 'W' \gset
set local role authenticated;
set local request.jwt.claim.sub = :'outsider';
insert into expectations values
  ('someone who is not the host cannot release',
   pg_temp.attempt(format('select public.organizer_release_manual_hold(%L)', :'release_w')), '42501');
set local role anon;
insert into expectations values
  ('nor can a visitor', pg_temp.attempt(format('select public.organizer_release_manual_hold(%L)', :'release_w')), '42501');
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_release_manual_hold(:'release_w');
reset role;
insert into expectations values
  ('releasing a held seat offers it to the next in line', pg_temp.roster(:'release_id'),
   'A=removed_by_organizer, W=removed_by_organizer, U5=offered, U6=waitlisted');
insert into expectations
select 'the release is audited with the status it had', before_state ->> 'status' || '>' || (after_state ->> 'status'),
       'pending_organizer_confirmation>removed_by_organizer'
from public.audit_logs where registration_id = :'release_w' and action = 'registration.manual_hold_released';
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into expectations values
  ('releasing again is refused, and offers nothing more',
   pg_temp.attempt(format('select public.organizer_release_manual_hold(%L)', :'release_w')), '55000');

-- Confirmed in one page, "release" pressed in another that still shows it held.
select public.organizer_edit_manual_participant(:'stale_w', null, null, 'confirmed');
insert into expectations values
  ('a seat confirmed meanwhile cannot be released from a stale page',
   pg_temp.attempt(format('select public.organizer_release_manual_hold(%L)', :'stale_w')), '55000');
select id as own_id from public.registrations where event_id = :'stale_id' and user_id = 'e0000000-0000-4000-8000-000000000007' \gset
insert into expectations values
  ('a self-managed registration cannot be released this way',
   pg_temp.attempt(format('select public.organizer_release_manual_hold(%L)', :'own_id')), '42501'),
  ('an unknown registration is not found',
   pg_temp.attempt('select public.organizer_release_manual_hold(''e0000000-0000-4000-8000-0000000000ff'')'), 'P0002');
reset role;
insert into expectations values
  ('the confirmed guest is still there', pg_temp.roster(:'stale_id') || ' / ' || pg_temp.roster(:'release_id'),
   'A=removed_by_organizer, W2=confirmed, U7=waitlisted, U8=waitlisted / A=removed_by_organizer, W=removed_by_organizer, U5=offered, U6=waitlisted');
insert into expectations
select 'function settings: ' || p.proname,
       has_function_privilege('authenticated', p.oid, 'execute') || '/' || has_function_privilege('anon', p.oid, 'execute')
       || ' ' || p.prosecdef || ' ' || array_to_string(p.proconfig, ';'),
       case p.proname when 'emit_registration_event' then 'false/false' else 'true/false' end
       || ' true search_path=pg_catalog, public, extensions'
from pg_proc p
where p.proname in ('emit_registration_event', 'organizer_edit_manual_participant', 'organizer_release_manual_hold', 'cancel_event');

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'manual seat lifecycle verification failed';
  end if;
  if (select count(*) from expectations) <> 29 then
    raise exception 'expected 29 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
\echo 'manual seat lifecycle: all checks passed'
rollback;
