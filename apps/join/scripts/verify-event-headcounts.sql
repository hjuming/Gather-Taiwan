-- event_headcounts() behaviour check. Self-asserting: any failed
-- expectation aborts with an error. Runs in one transaction and rolls
-- back, leaving no data behind.
\set ON_ERROR_STOP on
\set QUIET on
begin;

insert into auth.users (id) values
  ('a0000000-0000-4000-8000-00000000000a'),
  ('b0000000-0000-4000-8000-00000000000b'),
  ('c0000000-0000-4000-8000-00000000000c');
insert into public.users (id, email, display_name) values
  ('a0000000-0000-4000-8000-00000000000a', 'host@test.invalid', 'Host'),
  ('b0000000-0000-4000-8000-00000000000b', 'guest-b@test.invalid', 'Guest B'),
  ('c0000000-0000-4000-8000-00000000000c', 'guest-c@test.invalid', 'Guest C');

set local role authenticated;
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-00000000000a';
select public.create_organizer('headcount-org', 'Headcount Org') as org_id \gset
insert into public.events (
  organizer_id, created_by_user_id, slug, title, status, visibility,
  timezone, starts_at, ends_at, capacity, roster_show_capacity
) values
  (:'org_id', 'a0000000-0000-4000-8000-00000000000a', 'headcount-shared', 'Shared', 'published',
   'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 2, true),
  (:'org_id', 'a0000000-0000-4000-8000-00000000000a', 'headcount-hidden', 'Hidden', 'published',
   'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', null, false),
  (:'org_id', 'a0000000-0000-4000-8000-00000000000a', 'headcount-private', 'Private', 'published',
   'private', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', null, true);
select id as shared_id from public.events where slug = 'headcount-shared' \gset
select id as hidden_id from public.events where slug = 'headcount-hidden' \gset
select id as private_id from public.events where slug = 'headcount-private' \gset

-- Shared event, capacity 2: host + one walk-in take both seats, B and C queue.
select public.register_for_event(:'shared_id', 'k-host') \gset
select public.organizer_add_manual_participant(:'shared_id', 'Walk-in', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'hidden_id', 'Walk-in', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'private_id', 'Walk-in', null, 'confirmed') \gset
set local request.jwt.claim.sub = 'b0000000-0000-4000-8000-00000000000b';
select public.register_for_event(:'shared_id', 'k-b') \gset
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-00000000000c';
select public.register_for_event(:'shared_id', 'k-c') as c_registration \gset
select public.cancel_registration(:'c_registration', 'k-c-cancel');

create temp table expectations (label text, actual text, expected text) on commit drop;
grant all on expectations to anon, authenticated;

-- Host: sees every one of their events, shared or not.
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-00000000000a';
insert into expectations
select 'host sees all three', string_agg(e.slug || '=' || h.going || '+' || h.waitlisted, ',' order by e.slug),
       'headcount-hidden=1+0,headcount-private=1+0,headcount-shared=2+1'
from public.event_headcounts(array[:'shared_id', :'hidden_id', :'private_id']::uuid[]) h
join public.events e on e.id = h.event_id;

-- Signed-in guest: only the event that shares its count; cancelled rows are not counted.
set local request.jwt.claim.sub = 'c0000000-0000-4000-8000-00000000000c';
insert into expectations
select 'guest sees only the shared count', coalesce(string_agg(h.event_id || '=' || h.going || '+' || h.waitlisted, ','), ''),
       :'shared_id' || '=2+1'
from public.event_headcounts(array[:'shared_id', :'hidden_id', :'private_id']::uuid[]) h;

-- The function exposes totals only; the roster itself stays closed to guests.
insert into expectations
select 'guest still reads only their own registrations', count(*)::text, '1'
from public.registrations where event_id = :'shared_id';

-- Anonymous visitor: same visibility as a guest.
reset request.jwt.claim.sub;
set local role anon;
insert into expectations
select 'anon sees only the shared count', coalesce(string_agg(h.event_id || '=' || h.going || '+' || h.waitlisted, ','), ''),
       :'shared_id' || '=2+1'
from public.event_headcounts(array[:'shared_id', :'hidden_id', :'private_id']::uuid[]) h;

insert into expectations
select 'more than 100 ids returns nothing', count(*)::text, '0'
from public.event_headcounts(array_fill(:'shared_id'::uuid, array[101]));

reset role;
\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'event_headcounts verification failed';
  end if;
  if (select count(*) from expectations) <> 5 then
    raise exception 'expected 5 checks to run';
  end if;
end $$;
\echo 'event_headcounts: all checks passed'
rollback;
