-- Checks for 20261230020000: the same "add this guest" request, sent
-- again, makes one entry; a different request may add the same name.
-- Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-manual-add-once.sql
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

insert into auth.users (id) values
  ('f0000000-0000-4000-8000-000000000000'), ('f0000000-0000-4000-8000-000000000001');
insert into public.users (id, email, display_name) values
  ('f0000000-0000-4000-8000-000000000000', 'r8-host@test.invalid', 'Host'),
  ('f0000000-0000-4000-8000-000000000001', 'r8-other@test.invalid', 'Other');
\set host 'f0000000-0000-4000-8000-000000000000'
\set other 'f0000000-0000-4000-8000-000000000001'

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r8-org', 'R8 Org') as org_id \gset
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
values (:'org_id', :'host', 'r8-once', 'Once', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 2, true)
returning id as event_id \gset

select public.organizer_add_manual_participant_once(:'event_id', '大舅', null, 'confirmed', 'key-1') as first_id \gset
select public.organizer_add_manual_participant_once(:'event_id', '大舅', null, 'confirmed', 'key-1') as again_id \gset
insert into expectations values
  ('the same request again returns the entry it made', (:'first_id' = :'again_id')::text, 'true');
-- Spaces around the name are not a different request.
select public.organizer_add_manual_participant_once(:'event_id', ' 大舅 ', '', 'confirmed', 'key-1') as spaced_id \gset
insert into expectations values
  ('the same request with stray spaces is still the same request', (:'first_id' = :'spaced_id')::text, 'true');

select public.organizer_add_manual_participant_once(:'event_id', '大舅', null, 'confirmed', 'key-2') as second_id \gset
insert into expectations values
  ('another request may add the same name', (:'first_id' <> :'second_id')::text, 'true'),
  ('a key used for a different guest is refused',
   pg_temp.attempt(format('select public.organizer_add_manual_participant_once(%L, %L, null, %L, %L)', :'event_id', '二舅', 'confirmed', 'key-1')), '23505'),
  ('a blank key is refused',
   pg_temp.attempt(format('select public.organizer_add_manual_participant_once(%L, %L, null, %L, %L)', :'event_id', '二舅', 'confirmed', ' ')), '22023'),
  ('an unknown gathering is refused',
   pg_temp.attempt(format('select public.organizer_add_manual_participant_once(%L, %L, null, %L, %L)', '00000000-0000-4000-8000-000000000000', '二舅', 'confirmed', 'key-3')), 'P0002');

-- The third request finds the gathering full and waits; sent again it is
-- still that one waiting entry.
select public.organizer_add_manual_participant_once(:'event_id', '三舅', null, 'confirmed', 'key-4') as third_id \gset
select public.organizer_add_manual_participant_once(:'event_id', '三舅', null, 'confirmed', 'key-4') as third_again \gset
insert into expectations values
  ('a waiting entry is not doubled either', (:'third_id' = :'third_again')::text, 'true');

-- Someone who does not host the gathering.
set local request.jwt.claim.sub = :'other';
insert into expectations values
  ('someone else cannot add',
   pg_temp.attempt(format('select public.organizer_add_manual_participant_once(%L, %L, null, %L, %L)', :'event_id', '路人', 'confirmed', 'key-5')), '42501'),
  ('the host''s key is not theirs: it is a new request for them, and refused',
   pg_temp.attempt(format('select public.organizer_add_manual_participant_once(%L, %L, null, %L, %L)', :'event_id', '大舅', 'confirmed', 'key-1')), '42501');

reset role;
insert into expectations
select 'the list: two with the same name, one waiting, nobody else',
       string_agg(manual_display_name || '=' || status, ', ' order by (manual_display_name = '三舅'), id = :'second_id', id),
       '大舅=confirmed, 大舅=confirmed, 三舅=waitlisted'
from public.registrations where event_id = :'event_id';
insert into expectations
select 'a refused request leaves no record', count(*)::text, '3'
from public.idempotency_requests where operation = 'organizer_add_manual_participant';
insert into expectations values
  ('who may call it',
   has_function_privilege('authenticated', 'public.organizer_add_manual_participant_once(uuid,text,text,public.registration_status,text)', 'execute')
   || '/' || has_function_privilege('anon', 'public.organizer_add_manual_participant_once(uuid,text,text,public.registration_status,text)', 'execute'),
   'true/false'),
  ('the plain add still exists for other callers',
   has_function_privilege('authenticated', 'public.organizer_add_manual_participant(uuid,text,text,public.registration_status)', 'execute')::text, 'true');

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'manual add once verification failed';
  end if;
  if (select count(*) from expectations) <> 13 then
    raise exception 'expected 13 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
rollback;
