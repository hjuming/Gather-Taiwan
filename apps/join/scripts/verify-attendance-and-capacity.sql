-- Checks for the third review round of PR #5 (R7):
--   20270101010000 new gatherings show their headcount by default
--   20270101020000 the invitation page's attending_count is attendance
--   20270101030000 sign-up counts every occupied seat when there is one pool
-- Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-attendance-and-capacity.sql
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

insert into auth.users (id)
select ('d7000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(0, 3) n;
insert into public.users (id, email, display_name)
select ('d7000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'r9-' || n || '@test.invalid', 'U' || n
from generate_series(0, 3) n;
\set host 'd7000000-0000-4000-8000-000000000000'

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r9-org', 'R9 Org') as org_id \gset

-- ---------------------------------------------------------------------------
-- 1. A gathering created the way the create page does, without naming the
--    column, shows its count. One that says no keeps saying no.
-- ---------------------------------------------------------------------------
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity)
values (:'org_id', :'host', 'r9-default', 'Default', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', null)
returning id as default_id \gset
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
values (:'org_id', :'host', 'r9-hidden', 'Hidden', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', null, false)
returning id as hidden_id \gset
select public.organizer_add_manual_participant(:'default_id', 'Walk-in', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'hidden_id', 'Walk-in', null, 'confirmed') \gset
insert into expectations
select 'a new gathering shows its count unless told otherwise',
       string_agg(slug || '=' || roster_show_capacity, ', ' order by slug), 'r9-default=true, r9-hidden=false'
from public.events where id in (:'default_id', :'hidden_id');
reset request.jwt.claim.sub;
set local role anon;
insert into expectations
select 'a visitor is given the count of the default one only, with no limit set',
       coalesce(string_agg(e.slug || '=' || h.going, ', ' order by e.slug), ''), 'r9-default=1'
from public.event_headcounts(array[:'default_id', :'hidden_id']::uuid[]) h join public.events e on e.id = h.event_id;
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into expectations
select 'the host is given both',
       string_agg(e.slug || '=' || h.going, ', ' order by e.slug), 'r9-default=1, r9-hidden=1'
from public.event_headcounts(array[:'default_id', :'hidden_id']::uuid[]) h join public.events e on e.id = h.event_id;

-- ---------------------------------------------------------------------------
-- 2. The reviewer's case: 2 seats, invitation only. A and B are confirmed,
--    W waits. A is removed, so W's seat is held for the host. The gathering
--    is then made private. Attendance is 1 everywhere; 2 seats are taken.
-- ---------------------------------------------------------------------------
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, invite_only, timezone, starts_at, ends_at, capacity)
values (:'org_id', :'host', 'r9-invite', 'Invite', 'published', 'unlisted', true, 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 2)
returning id as invite_id \gset
select public.organizer_add_manual_participant(:'invite_id', 'A', null, 'confirmed') as a_id \gset
select public.organizer_add_manual_participant(:'invite_id', 'B', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'invite_id', 'W', null, 'confirmed') \gset
select public.organizer_remove_manual_participant(:'a_id');
update public.events set visibility = 'private' where id = :'invite_id';
insert into expectations
select 'the line-up: B confirmed, W held for the host',
       string_agg(manual_display_name || '=' || status, ', ' order by manual_display_name),
       'A=removed_by_organizer, B=confirmed, W=pending_organizer_confirmation'
from public.registrations where event_id = :'invite_id';
insert into expectations
select 'my gatherings: going / waiting / taken', h.going || '/' || h.waitlisted || '/' || h.held, '1/0/2'
from public.event_headcounts(array[:'invite_id']::uuid[]) h;
insert into expectations
select 'the invitation page says the same attendance, as the host sees it',
       (public.get_event_invitation_by_slug('r9-invite', null) ->> 'attending_count'), '1';

-- An invitee answers through their own link.
select public.organizer_add_event_invitation_target(:'invite_id', '朋友') as target_id \gset
select public.organizer_issue_event_invitation_token(:'target_id') as token \gset
reset request.jwt.claim.sub;
set local role anon;
insert into expectations values
  ('with both seats taken the invitee cannot say yes: a held seat still takes up room',
   pg_temp.attempt(format('select public.respond_to_event_invitation(%L, %L, %L)', 'r9-invite', :'token', 'attending')), '53300');
-- The host releases W's seat; now the invitee can come.
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_release_manual_hold((select id from public.registrations where event_id = :'invite_id' and manual_display_name = 'W'));
reset request.jwt.claim.sub;
set local role anon;
insert into expectations
select 'the invitee says yes and is told the attendance: B and them',
       (public.respond_to_event_invitation('r9-invite', :'token', 'attending') ->> 'attending_count'), '2';
insert into expectations
select 'and reads the same on the invitation page',
       (public.get_event_invitation_by_slug('r9-invite', :'token') ->> 'attending_count'), '2';
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into expectations
select 'the other counts agree', h.going || '/' || h.waitlisted || '/' || h.held, '2/0/2'
from public.event_headcounts(array[:'invite_id']::uuid[]) h;
insert into expectations values
  ('who may call the helper',
   coalesce((select string_agg(has_function_privilege(caller, p.oid, 'execute')::text, '/' order by caller desc)
             from pg_proc p, unnest(array['authenticated', 'anon']) caller
             where p.pronamespace = 'public'::regnamespace and p.proname = 'event_attendance_count'), 'missing'),
   'false/false'),
  ('the invitation functions keep their callers',
   has_function_privilege('anon', 'public.get_event_invitation_by_slug(text,text)', 'execute')
   || '/' || has_function_privilege('anon', 'public.respond_to_event_invitation(text,text,text)', 'execute'), 'true/true');

-- ---------------------------------------------------------------------------
-- 3. A private gathering of 2 with two invitees coming is made public and
--    open to all. Both seats are taken: the next sign-up waits.
-- ---------------------------------------------------------------------------
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, invite_only, timezone, starts_at, ends_at, capacity)
values (:'org_id', :'host', 'r9-opened', 'Opened', 'published', 'private', true, 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 2)
returning id as opened_id \gset
select public.organizer_add_event_invitation_target(:'opened_id', '甲') as t1 \gset
select public.organizer_issue_event_invitation_token(:'t1') as token1 \gset
select public.organizer_add_event_invitation_target(:'opened_id', '乙') as t2 \gset
select public.organizer_issue_event_invitation_token(:'t2') as token2 \gset
reset request.jwt.claim.sub;
set local role anon;
select public.respond_to_event_invitation('r9-opened', :'token1', 'attending') \gset
select public.respond_to_event_invitation('r9-opened', :'token2', 'attending') \gset
set local role authenticated;
set local request.jwt.claim.sub = :'host';
update public.events set visibility = 'public', invite_only = false where id = :'opened_id';
set local request.jwt.claim.sub = 'd7000000-0000-4000-8000-000000000001';
select public.register_for_event(:'opened_id', 'r9-opened-1') as late_id \gset
reset role;
insert into expectations
select 'the third person waits instead of making it 3 of 2', status::text, 'waitlisted'
from public.registrations where id = :'late_id';
set local role authenticated;
set local request.jwt.claim.sub = :'host';
insert into expectations
select 'counts after: going / waiting / taken', h.going || '/' || h.waitlisted || '/' || h.held, '2/1/2'
from public.event_headcounts(array[:'opened_id']::uuid[]) h;

-- A gathering with room still seats people, with or without a limit.
set local request.jwt.claim.sub = 'd7000000-0000-4000-8000-000000000002';
select public.register_for_event(:'default_id', 'r9-default-2') as roomy_id \gset
reset role;
insert into expectations
select 'a gathering without a limit still confirms', status::text, 'confirmed'
from public.registrations where id = :'roomy_id';

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'attendance and capacity verification failed';
  end if;
  if (select count(*) from expectations) <> 15 then
    raise exception 'expected 15 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
rollback;
