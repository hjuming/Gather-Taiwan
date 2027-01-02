-- Checks for 20260815060000 and 20261228030000: removing a manually added
-- participant offers the freed seat to the waitlist of the same seat pool,
-- and a waitlisted entry without an account has its seat held for the host.
-- Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-manual-removal-promotion.sql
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
-- "name=status" for everyone on a gathering, in the order they arrived.
create function pg_temp.roster(p_event_id uuid) returns text language sql as $$
  select string_agg(coalesce(r.manual_display_name, u.display_name) || '=' || r.status || '/' || r.seat_pool, ', ' order by r.created_at, r.id)
  from public.registrations r left join public.users u on u.id = r.user_id
  where r.event_id = p_event_id
$$;

insert into auth.users (id)
select ('c0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(0, 12) n;
insert into public.users (id, email, display_name)
select ('c0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'r4-' || n || '@test.invalid', 'U' || n
from generate_series(0, 12) n;
\set host 'c0000000-0000-4000-8000-000000000000'

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r4-org', 'R4 Org') as org_id \gset
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, invite_reserved_seats, invite_pool_deadline, roster_show_capacity)
values
  (:'org_id', :'host', 'r4-plain', 'One pool', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 2, null, null, true),
  (:'org_id', :'host', 'r4-pools', 'Two pools', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 3, 1, now() + interval '4 days', true),
  (:'org_id', :'host', 'r4-waiting', 'Removing someone who was only waiting', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 1, null, null, true);
select id as plain_id from public.events where slug = 'r4-plain' \gset
select id as pools_id from public.events where slug = 'r4-pools' \gset
select id as waiting_id from public.events where slug = 'r4-waiting' \gset

-- ---------------------------------------------------------------------------
-- One pool, 2 seats: A and B added by the host, then U1, U2 wait in that order.
-- ---------------------------------------------------------------------------
select public.organizer_add_manual_participant(:'plain_id', 'A', null, 'confirmed') as plain_a \gset
select public.organizer_add_manual_participant(:'plain_id', 'B', null, 'confirmed') as plain_b \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000001';
select public.register_for_event(:'plain_id', 'r4-plain-1') \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000002';
select public.register_for_event(:'plain_id', 'r4-plain-2') \gset

set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'plain_a');
reset role;
insert into expectations values
  ('removing a seated guest offers the seat to whoever waited longest',
   pg_temp.roster(:'plain_id'),
   'A=removed_by_organizer/public, B=confirmed/public, U1=offered/public, U2=waitlisted/public');
insert into expectations
select 'the offer runs for 24 hours', ((offer_expires_at - offered_at) = interval '24 hours')::text, 'true'
from public.registrations where event_id = :'plain_id' and status = 'offered';
insert into expectations
select 'the person offered the seat is told', count(*)::text, '1'
from public.outbox_events
where event_id = :'plain_id' and recipient_user_id = 'c0000000-0000-4000-8000-000000000001' and notification_kind = 'registration.offered';
insert into expectations
select 'the removal is audited with the status it had', before_state ->> 'status' || '>' || (after_state ->> 'status'), 'confirmed>removed_by_organizer'
from public.audit_logs where registration_id = :'plain_a' and action = 'registration.manual_removed';

-- Nobody jumps the queue: a new sign-up waits behind U2.
set local role authenticated;
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000003';
select public.register_for_event(:'plain_id', 'r4-plain-3') \gset
insert into expectations
select 'a new sign-up cannot take the freed seat', held || ' held, new sign-up ' ||
       (select status from public.registrations where event_id = :'plain_id' and user_id = auth.uid()), '2 held, new sign-up waitlisted'
from public.event_headcounts(array[:'plain_id']::uuid[]);

-- Removing the second one offers the next in line.
set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'plain_b');
reset role;
insert into expectations values
  ('the next removal offers the next in line',
   pg_temp.roster(:'plain_id'),
   'A=removed_by_organizer/public, B=removed_by_organizer/public, U1=offered/public, U2=offered/public, U3=waitlisted/public');

-- ---------------------------------------------------------------------------
-- Two pools, 3 seats of which 1 is reserved for invitees. U4 and U5 are
-- invited: U4 takes the invite seat, U5 waits for it. Then U6 waits for a
-- public seat. A manual guest is always in the public pool.
-- ---------------------------------------------------------------------------
insert into public.event_invitees (event_id, invitee_type, invitee_key_hash, claimed_at, claimed_by_user_id, created_by_user_id)
select :'pools_id', 'verified_email', 'r4-' || n, now(), ('c0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, :'host'
from generate_series(4, 5) n;
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_add_manual_participant(:'pools_id', 'A', null, 'confirmed') as pools_a \gset
select public.organizer_add_manual_participant(:'pools_id', 'B', null, 'confirmed') as pools_b \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000004';
select public.register_for_event(:'pools_id', 'r4-pools-4') \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000005';
select public.register_for_event(:'pools_id', 'r4-pools-5') \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000006';
select public.register_for_event(:'pools_id', 'r4-pools-6') \gset
reset role;
insert into expectations values
  ('two pools, before', pg_temp.roster(:'pools_id'),
   'A=confirmed/public, B=confirmed/public, U4=confirmed/invite, U5=waitlisted/invite, U6=waitlisted/public');

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'pools_a');
reset role;
insert into expectations values
  ('a freed public seat goes to the public waitlist, not to an invitee who waited longer',
   pg_temp.roster(:'pools_id'),
   'A=removed_by_organizer/public, B=confirmed/public, U4=confirmed/invite, U5=waitlisted/invite, U6=offered/public');

-- ---------------------------------------------------------------------------
-- event_headcounts() (20261230010000) must read the same before and after
-- the sweep settles a run-out offer. Here U6's public offer runs out while
-- the only one waiting is U5, in the invite pool.
-- ---------------------------------------------------------------------------
create function pg_temp.counts(p_event_id uuid) returns text language plpgsql as $$
declare
  v_counts text;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', 'c0000000-0000-4000-8000-000000000000', true);
  select h.going || '/' || h.waitlisted || '/' || h.held into v_counts
  from public.event_headcounts(array[p_event_id]) h;
  perform set_config('role', 'postgres', true);
  return v_counts;
end $$;

-- What is seen inside a savepoint is kept in psql variables: rolling the
-- savepoint back would undo rows written to the expectations table.
savepoint pools_apart;
set local session_replication_role = replica;
update public.registrations set offered_at = now() - interval '25 hours', offer_expires_at = now() - interval '1 hour'
where event_id = :'pools_id' and status = 'offered';
set local session_replication_role = origin;
select pg_temp.counts(:'pools_id') as apart_before \gset
select public.sweep_event_locked(:'pools_id');
select pg_temp.counts(:'pools_id') as apart_after, pg_temp.roster(:'pools_id') as apart_roster \gset
rollback to savepoint pools_apart;
insert into expectations values
  ('pools apart, before the sweep: the run-out public seat is free, the invitee still waits', :'apart_before', '2/1/2'),
  ('pools apart, after the sweep: the same numbers', :'apart_after', '2/1/2'),
  ('pools apart: the sweep left the invitee waiting', :'apart_roster',
   'A=removed_by_organizer/public, B=confirmed/public, U4=confirmed/invite, U5=waitlisted/invite, U6=offer_expired/public');

-- The same, but the reserve's deadline has passed: the sweep will merge the
-- pools, so the invitee does take the seat, and is counted that way first.
savepoint pools_due;
set local session_replication_role = replica;
update public.registrations set offered_at = now() - interval '25 hours', offer_expires_at = now() - interval '1 hour'
where event_id = :'pools_id' and status = 'offered';
update public.events set invite_pool_deadline = now() - interval '1 minute' where id = :'pools_id';
set local session_replication_role = origin;
select pg_temp.counts(:'pools_id') as due_before \gset
select public.sweep_event_locked(:'pools_id');
select pg_temp.counts(:'pools_id') as due_after, pg_temp.roster(:'pools_id') as due_roster \gset
rollback to savepoint pools_due;
insert into expectations values
  ('deadline passed, before the sweep: the invitee is counted as taking the seat', :'due_before', '2/0/3'),
  ('deadline passed, after the sweep: the same numbers', :'due_after', '2/0/3'),
  ('deadline passed: the sweep offered the seat to the invitee', :'due_roster',
   'A=removed_by_organizer/public, B=confirmed/public, U4=confirmed/invite, U5=offered/invite, U6=offer_expired/public');

-- Once the invite pool is released there is one queue: U5 is next.
set local session_replication_role = replica;
update public.events set invite_pool_deadline = now() - interval '1 hour', invite_pool_released_at = now() where id = :'pools_id';
set local session_replication_role = origin;
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'pools_b');
reset role;
insert into expectations values
  ('after the invite pool is released the longest wait wins whatever the pool',
   pg_temp.roster(:'pools_id'),
   'A=removed_by_organizer/public, B=removed_by_organizer/public, U4=confirmed/invite, U5=offered/invite, U6=offered/public');

-- ---------------------------------------------------------------------------
-- 1 seat: U7 has it, the host puts W on the waitlist, U8 waits behind W.
-- Removing W frees nothing.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000007';
select public.register_for_event(:'waiting_id', 'r4-waiting-7') \gset
set local request.jwt.claim.sub = :'host';
select public.organizer_add_manual_participant(:'waiting_id', 'W', null, 'waitlisted') as waiting_w \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000008';
select public.register_for_event(:'waiting_id', 'r4-waiting-8') \gset
set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'waiting_w');
reset role;
insert into expectations values
  ('removing someone who was only waiting promotes nobody',
   pg_temp.roster(:'waiting_id'),
   'U7=confirmed/public, W=removed_by_organizer/public, U8=waitlisted/public');

-- ---------------------------------------------------------------------------
-- 20261228030000. The next in line was added by the host and has no
-- account. Two gatherings of 1 seat, same line-up: A seated; W (manual)
-- then U11 waiting. One is confirmed by the host, the other released.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
select :'org_id', :'host', slug, slug, 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 1, true
from unnest(array['r4-keep', 'r4-release', 'r4-cancel']) slug;
select id as keep_id from public.events where slug = 'r4-keep' \gset
select id as release_id from public.events where slug = 'r4-release' \gset
select id as cancel_id from public.events where slug = 'r4-cancel' \gset
select public.organizer_add_manual_participant(:'keep_id', 'A', null, 'confirmed') as keep_a \gset
select public.organizer_add_manual_participant(:'keep_id', 'W', null, 'waitlisted') as keep_w \gset
select public.organizer_add_manual_participant(:'release_id', 'A', null, 'confirmed') as release_a \gset
select public.organizer_add_manual_participant(:'release_id', 'W', null, 'waitlisted') as release_w \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000011';
select public.register_for_event(:'keep_id', 'r4-keep-11') \gset
select public.register_for_event(:'release_id', 'r4-release-11') \gset

set local request.jwt.claim.sub = :'host';
insert into expectations values
  ('removal works when the next in line has no account',
   pg_temp.attempt(format('select public.organizer_remove_manual_participant(%L)', :'keep_a'))
   || '/' || pg_temp.attempt(format('select public.organizer_remove_manual_participant(%L)', :'release_a')), 'ok/ok');
reset role;
insert into expectations values
  ('the seat is held for the host to confirm; nobody behind moves up',
   pg_temp.roster(:'keep_id'),
   'A=removed_by_organizer/public, W=pending_organizer_confirmation/public, U11=waitlisted/public');
insert into expectations
select 'a held seat has no deadline and is on record', (offer_expires_at is null) || ' ' ||
       (select count(*) from public.audit_logs where registration_id = :'keep_w' and action = 'registration.manual_seat_held'), 'true 1'
from public.registrations where id = :'keep_w';

-- U12 signs up now: the seat is taken, so U12 waits behind U11.
set local role authenticated;
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000012';
select public.register_for_event(:'keep_id', 'r4-keep-12') \gset
select public.register_for_event(:'release_id', 'r4-release-12') \gset
insert into expectations
select 'held, not attending: counts against capacity but not as going; U12 cannot jump in',
       going || ' going, ' || held || ' held, ' || waitlisted || ' waiting, U12 ' ||
       (select status from public.registrations where event_id = :'keep_id' and user_id = auth.uid()),
       '0 going, 1 held, 2 waiting, U12 waitlisted'
from public.event_headcounts(array[:'keep_id']::uuid[]);

-- Only the host decides.
insert into expectations values
  ('someone who is not the host can neither confirm nor release',
   pg_temp.attempt(format('select public.organizer_edit_manual_participant(%L, null, null, ''confirmed'')', :'keep_w'))
   || '/' || pg_temp.attempt(format('select public.organizer_remove_manual_participant(%L)', :'keep_w')), '42501/42501');

-- Option 1: the host confirms. Doing it twice changes nothing more.
set local request.jwt.claim.sub = :'host';
select public.organizer_edit_manual_participant(:'keep_w', null, null, 'confirmed');
select public.organizer_edit_manual_participant(:'keep_w', null, null, 'confirmed');
reset role;
insert into expectations
select 'confirmed by the host: now attending, the queue is untouched',
       going || ' going, ' || held || ' held; ' || pg_temp.roster(:'keep_id'),
       '1 going, 1 held; A=removed_by_organizer/public, W=confirmed/public, U11=waitlisted/public, U12=waitlisted/public'
from public.event_headcounts(array[:'keep_id']::uuid[]);

-- Option 2: the host releases. The seat goes to the next in line, in order.
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'release_w');
reset role;
insert into expectations values
  ('released by the host: the next in line is offered the seat',
   pg_temp.roster(:'release_id'),
   'A=removed_by_organizer/public, W=removed_by_organizer/public, U11=offered/public, U12=waitlisted/public');
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_remove_manual_participant(:'release_w');
reset role;
insert into expectations values
  ('releasing again offers nothing more',
   pg_temp.roster(:'release_id'),
   'A=removed_by_organizer/public, W=removed_by_organizer/public, U11=offered/public, U12=waitlisted/public');

-- The same hold applies whatever frees the seat: here a guest cancels.
set local role authenticated;
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000010';
select public.register_for_event(:'cancel_id', 'r4-cancel-10') as cancel_reg \gset
set local request.jwt.claim.sub = :'host';
select public.organizer_add_manual_participant(:'cancel_id', 'W', null, 'waitlisted') \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000010';
insert into expectations values
  ('a guest can cancel when the next in line has no account',
   pg_temp.attempt(format('select public.cancel_registration(%L, ''r4-cancel-10-cancel'')', :'cancel_reg')), 'ok');
reset role;
insert into expectations values
  ('and that seat is held for the host too',
   pg_temp.roster(:'cancel_id'), 'U10=cancelled/public, W=pending_organizer_confirmation/public');
-- 20260815060000: the engine's internal steps cannot be called directly.
set local role authenticated;
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000012';
insert into expectations values
  ('a signed-in user cannot promote or sweep directly',
   pg_temp.attempt(format('select public.promote_next_waitlisted_locked(%L, ''public'')', :'keep_id'))
   || '/' || pg_temp.attempt(format('select public.sweep_event_locked(%L)', :'keep_id')), '42501/42501');
set local role anon;
insert into expectations values
  ('nor can a visitor',
   pg_temp.attempt(format('select public.promote_next_waitlisted_locked(%L, ''public'')', :'keep_id'))
   || '/' || pg_temp.attempt(format('select public.sweep_event_locked(%L)', :'keep_id')), '42501/42501');
reset role;
insert into expectations values
  ('and the queue is as it was', pg_temp.roster(:'keep_id'),
   'A=removed_by_organizer/public, W=confirmed/public, U11=waitlisted/public, U12=waitlisted/public');
insert into expectations
select 'the promotion function itself is not callable by clients',
       has_function_privilege('authenticated', p.oid, 'execute') || '/' || has_function_privilege('anon', p.oid, 'execute') || ' ' || p.prosecdef,
       'false/false true'
from pg_proc p where p.oid = 'public.promote_next_waitlisted_locked(uuid,public.seat_pool)'::regprocedure;

-- ---------------------------------------------------------------------------
-- Who may do it is as before.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_add_manual_participant(:'waiting_id', 'X', null, 'waitlisted') as waiting_x \gset
select id as own_id from public.registrations where event_id = :'waiting_id' and user_id = 'c0000000-0000-4000-8000-000000000007' \gset
insert into expectations values
  ('a self-managed registration cannot be removed this way',
   pg_temp.attempt(format('select public.organizer_remove_manual_participant(%L)', :'own_id')), '42501');
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-000000000009';
insert into expectations values
  ('someone who is not the host cannot remove',
   pg_temp.attempt(format('select public.organizer_remove_manual_participant(%L)', :'waiting_x')), '42501'),
  ('an unknown registration is not found',
   pg_temp.attempt('select public.organizer_remove_manual_participant(''c0000000-0000-4000-8000-0000000000ff'')'), 'P0002');
reset role;
insert into expectations
select 'still authenticated only, definer, same search_path',
       has_function_privilege('authenticated', p.oid, 'execute') || '/' || has_function_privilege('anon', p.oid, 'execute')
       || ' ' || p.prosecdef || ' ' || array_to_string(p.proconfig, ';'),
       'true/false true search_path=pg_catalog, public, extensions'
from pg_proc p where p.oid = 'public.organizer_remove_manual_participant(uuid)'::regprocedure;

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'manual removal verification failed';
  end if;
  if (select count(*) from expectations) <> 34 then
    raise exception 'expected 34 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
\echo 'manual removal promotion: all checks passed'
rollback;
