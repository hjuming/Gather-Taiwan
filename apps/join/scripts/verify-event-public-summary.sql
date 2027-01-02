-- Checks for the fourth review round of PR #5 (R8):
--   20270102010000 gatherings already public show their count
--   20270102020000 event_public_summary(slug), what /app/api/event-summary returns
-- The summary is read as a signed-out caller with nothing but the grants the
-- migrations give: no service_role, and no table grant added by the test.
-- Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-event-public-summary.sql
\set ON_ERROR_STOP on
\set QUIET on
begin;

create temp table expectations (label text, actual text, expected text) on commit drop;
grant all on expectations to anon, authenticated;

insert into auth.users (id) values ('d8000000-0000-4000-8000-000000000000'), ('d8000000-0000-4000-8000-000000000001');
insert into public.users (id, email, display_name) values
  ('d8000000-0000-4000-8000-000000000000', 'r10-h@test.invalid', 'Host'),
  ('d8000000-0000-4000-8000-000000000001', 'r10-g@test.invalid', 'Guest');
\set host 'd8000000-0000-4000-8000-000000000000'

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r10-org', '  巷口咖啡  ') as org_id \gset

-- Seven gatherings as they stand before the data migration: all hide the count.
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
select :'org_id', :'host', slug, slug, status::public.event_status, visibility::public.event_visibility, 'Asia/Taipei',
       now() + interval '5 days', now() + interval '5 days 2 hours', capacity, false
from (values
  ('r10-public',       'published', 'public',   2),
  ('r10-public-open',  'published', 'public',   null),
  ('r10-public-draft', 'draft',     'public',   5),
  ('r10-unlisted',     'published', 'unlisted', 5),
  ('r10-private',      'published', 'private',  5)
) as t(slug, status, visibility, capacity);
-- One whose host already shows the count, and one made after the switch existed and turned off.
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
values (:'org_id', :'host', 'r10-unlisted-shown', 'shown', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 3, true);

select id as public_id from public.events where slug = 'r10-public' \gset
select id as open_id from public.events where slug = 'r10-public-open' \gset
select id as shown_id from public.events where slug = 'r10-unlisted-shown' \gset
-- r10-public: one confirmed, one held for the host, one waiting. Attendance is 1.
select public.organizer_add_manual_participant(:'public_id', 'A', null, 'confirmed') as a_id \gset
select public.organizer_add_manual_participant(:'public_id', 'B', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'public_id', 'W', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'public_id', 'W2', null, 'confirmed') \gset
select public.organizer_remove_manual_participant(:'a_id');
select public.organizer_add_manual_participant(:'open_id', 'C', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'open_id', 'D', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'shown_id', 'E', null, 'confirmed') \gset
reset role;

-- ---------------------------------------------------------------------------
-- 1. The data migration, run from its own file, twice.
-- ---------------------------------------------------------------------------
create temp table before_rows on commit drop as
  select id, slug, to_jsonb(e) - 'roster_show_capacity' as rest, roster_show_capacity from public.events e where slug like 'r10-%';
create temp table before_registrations on commit drop as
  select id, to_jsonb(r) as row from public.registrations r where event_id in (select id from before_rows);
\ir ../supabase/migrations/20270102010000_public_gatherings_show_headcount.sql
insert into expectations
select 'only public gatherings were switched on, whatever their status',
       string_agg(e.slug, ', ' order by e.slug), 'r10-public, r10-public-draft, r10-public-open'
from public.events e join before_rows b using (id) where e.roster_show_capacity is distinct from b.roster_show_capacity;
insert into expectations
select 'unlisted and private keep what they had',
       string_agg(slug || '=' || roster_show_capacity, ', ' order by slug),
       'r10-private=false, r10-unlisted=false, r10-unlisted-shown=true'
from public.events where slug like 'r10-%' and visibility <> 'public';
insert into expectations
select 'no other column of any gathering changed', count(*)::text, '0'
from public.events e join before_rows b using (id) where to_jsonb(e) - 'roster_show_capacity' is distinct from b.rest;
insert into expectations
select 'no registration changed', count(*)::text, '0'
from public.registrations r join before_registrations b using (id) where to_jsonb(r) is distinct from b.row;
create temp table after_first on commit drop as select id, to_jsonb(e) as row from public.events e where slug like 'r10-%';
\ir ../supabase/migrations/20270102010000_public_gatherings_show_headcount.sql
insert into expectations
select 'running it again changes nothing', count(*)::text, '0'
from public.events e join after_first b using (id) where to_jsonb(e) is distinct from b.row;

-- ---------------------------------------------------------------------------
-- 2. The summary, as the Worker calls it: signed out, publishable key.
-- ---------------------------------------------------------------------------
set local role anon;
insert into expectations values
  ('a slug nobody has gives nothing, which the Worker answers with 404',
   coalesce(public.event_public_summary('r10-no-such-gathering')::text, 'null'), 'null'),
  ('a public gathering: the name trimmed, the limit, and attendance only',
   public.event_public_summary('r10-public')::text,
   '{"going": 1, "capacity": 2, "show_capacity": true, "organizer_display_name": "巷口咖啡"}'),
  ('a public gathering without a limit still has a count',
   public.event_public_summary('r10-public-open')::text,
   '{"going": 2, "capacity": null, "show_capacity": true, "organizer_display_name": "巷口咖啡"}'),
  ('an unlisted gathering whose host shows the count',
   public.event_public_summary('r10-unlisted-shown')::text,
   '{"going": 1, "capacity": 3, "show_capacity": true, "organizer_display_name": "巷口咖啡"}'),
  ('an unlisted gathering that hides its count returns none',
   public.event_public_summary('r10-unlisted')::text,
   '{"going": null, "capacity": 5, "show_capacity": false, "organizer_display_name": "巷口咖啡"}'),
  ('a private gathering gives nothing',
   coalesce(public.event_public_summary('r10-private')::text, 'null'), 'null'),
  ('a draft gives nothing',
   coalesce(public.event_public_summary('r10-public-draft')::text, 'null'), 'null');

-- The host turns the count off: it stops being returned at once.
set local role authenticated;
set local request.jwt.claim.sub = :'host';
update public.events set roster_show_capacity = false where id = :'public_id';
reset request.jwt.claim.sub;
set local role anon;
insert into expectations values
  ('after the host turns it off the count is not returned',
   public.event_public_summary('r10-public') ->> 'going' is null || '/' || (public.event_public_summary('r10-public') ->> 'show_capacity'),
   'true/false');

-- The function is the only way in: the signed-out caller still cannot read the tables behind it.
create function pg_temp.attempt(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;
insert into expectations values
  ('a signed-out caller cannot read organizers', pg_temp.attempt('select count(*) from public.organizers'), '42501'),
  ('nor registrations', pg_temp.attempt('select count(*) from public.registrations'), '42501'),
  ('nor invitation targets', pg_temp.attempt('select count(*) from public.event_invitation_targets'), '42501');
reset role;
insert into expectations values
  ('who may call it: anon / authenticated',
   has_function_privilege('anon', 'public.event_public_summary(text)', 'execute')
   || '/' || has_function_privilege('authenticated', 'public.event_public_summary(text)', 'execute'), 'true/true');

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'event public summary verification failed';
  end if;
  if (select count(*) from expectations) <> 17 then
    raise exception 'expected 17 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
rollback;
