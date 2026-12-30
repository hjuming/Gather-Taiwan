-- Checks for the second review round of PR #5:
--   20261228020000 register_for_event judges answers the way the form does
--   20261228040000 event_headcounts().held allows for offers that have run out
-- Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-answers-and-offers.sql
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
select ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(0, 30) n;
insert into public.users (id, email, display_name)
select ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'r2-' || n || '@test.invalid', 'R2 ' || n
from generate_series(0, 30) n;
\set host 'a0000000-0000-4000-8000-000000000000'

set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r2-org', 'R2 Org') as org_id \gset
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
values
  (:'org_id', :'host', 'r2-answers', 'Answers', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', null, true),
  (:'org_id', :'host', 'r2-free', 'Offer runs out, nobody waiting', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 3, true),
  (:'org_id', :'host', 'r2-queued', 'Offer runs out, someone waiting', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', 3, true);
select id as answers_id from public.events where slug = 'r2-answers' \gset
select id as free_id from public.events where slug = 'r2-free' \gset
select id as queued_id from public.events where slug = 'r2-queued' \gset
insert into public.event_fields (event_id, field_key, label, field_type, is_required, options, position) values
  (:'answers_id', 'diet', 'Diet', 'short_text', true, null, 1),
  (:'answers_id', 'days', 'Days', 'multiple_choice', true, '["sat","sun"]', 2),
  (:'answers_id', 'agree', 'Agree', 'boolean', true, null, 3),
  (:'answers_id', 'ride', 'Ride', 'single_choice', false, '["self","lift"]', 4),
  (:'answers_id', 'note', 'Note', 'long_text', false, null, 5);

-- ---------------------------------------------------------------------------
-- D. Answers. Each row: who, the answers sent, the SQLSTATE expected.
-- A complete, valid set is {"diet":"素","days":["sat"],"agree":false}.
-- ---------------------------------------------------------------------------
create temp table cases (n integer, label text, answers jsonb, expected text) on commit drop;
grant all on cases to authenticated;
insert into cases values
  (1,  'required text: only spaces',            '{"diet":"   ","days":["sat"],"agree":true}', '22023'),
  (2,  'required text: full-width and nbsp',    jsonb_build_object('diet', U&'\3000\00A0 ', 'days', '["sat"]'::jsonb, 'agree', true), '22023'),
  (3,  'required text: JSON null',              '{"diet":null,"days":["sat"],"agree":true}', '22023'),
  (4,  'required text: empty string',           '{"diet":"","days":["sat"],"agree":true}', '22023'),
  (5,  'required multiple choice: empty list',  '{"diet":"素","days":[],"agree":true}', '22023'),
  (6,  'required multiple choice: null',        '{"diet":"素","days":null,"agree":true}', '22023'),
  (7,  'required yes/no: missing',              '{"diet":"素","days":["sat"]}', '22023'),
  (8,  'required yes/no: null',                 '{"diet":"素","days":["sat"],"agree":null}', '22023'),
  (9,  'text answered with a number',           '{"diet":5,"days":["sat"],"agree":true}', '22023'),
  (10, 'multiple choice answered with a string','{"diet":"素","days":"sat","agree":true}', '22023'),
  (11, 'multiple choice with an unknown option','{"diet":"素","days":["sat","mon"],"agree":true}', '22023'),
  (12, 'single choice with an unknown option',  '{"diet":"素","days":["sat"],"agree":true,"ride":"taxi"}', '22023'),
  (13, 'yes/no answered with a string',         '{"diet":"素","days":["sat"],"agree":"yes"}', '22023'),
  (14, 'no answers at all',                     '{}', '22023'),
  (15, 'required yes/no: false is an answer',   '{"diet":"素","days":["sat"],"agree":false}', 'ok'),
  (16, 'optional answers left blank',           '{"diet":" 素 ","days":["sat","sun"],"agree":true,"ride":"","note":"  ","extra":"x"}', 'ok'),
  (17, 'everything answered',                   '{"diet":"素","days":["sun"],"agree":true,"ride":"lift","note":"晚到"}', 'ok');

do $$
declare
  c record;
  outcome text;
begin
  for c in select * from cases order by n loop
    perform set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-' || lpad(c.n::text, 12, '0'), true);
    outcome := pg_temp.attempt(format(
      'select public.register_for_event(%L, %L, %L::jsonb)',
      (select id from public.events where slug = 'r2-answers'), 'r2-' || c.n, c.answers));
    insert into expectations values ('D' || c.n || ' ' || c.label, outcome, c.expected);
  end loop;
end $$;

reset role;
insert into expectations
select 'D refused sign-ups leave nothing behind',
       (select count(*) from public.registrations where event_id = :'answers_id')
       || ' registrations, ' || (select count(*) from public.idempotency_requests where event_id = :'answers_id')
       || ' keys, ' || (select count(*) from public.outbox_events where event_id = :'answers_id') || ' events',
       '3 registrations, 3 keys, 3 events';
insert into expectations
select 'D false is stored, as false', string_agg(f.field_key || '=' || a.answer_value::text, ',' order by f.position),
       'diet="素",days=["sat"],agree=false'
from public.registration_answers a join public.event_fields f on f.id = a.event_field_id
join public.registrations r on r.id = a.registration_id
where r.user_id = 'a0000000-0000-4000-8000-000000000015';
insert into expectations
select 'D blank optional answers and unknown keys are not stored', string_agg(f.field_key, ',' order by f.position), 'diet,days,agree'
from public.registration_answers a join public.event_fields f on f.id = a.event_field_id
join public.registrations r on r.id = a.registration_id
where r.user_id = 'a0000000-0000-4000-8000-000000000016';
insert into expectations
select 'D a full set is stored whole', count(*)::text, '5'
from public.registration_answers a join public.registrations r on r.id = a.registration_id
where r.user_id = 'a0000000-0000-4000-8000-000000000017';

-- ---------------------------------------------------------------------------
-- C. Why the page must not reuse a key once its sign-up is known to have
-- landed: after a cancellation the old key answers with the cancelled
-- registration and changes nothing; only a new key signs up again.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000015';
select id as first_id from public.registrations where user_id = 'a0000000-0000-4000-8000-000000000015' \gset
select public.cancel_registration(:'first_id', 'r2-15-cancel');
select public.register_for_event(:'answers_id', 'r2-15', '{"diet":"素","days":["sat"],"agree":false}') as replayed_id \gset
insert into expectations
select 'C the old key replays the cancelled sign-up and makes nothing',
       (:'replayed_id' = :'first_id') || ' ' || status || ' ' || (select count(*) from public.registrations where user_id = auth.uid()),
       'true cancelled 1'
from public.registrations where id = :'first_id';
select public.register_for_event(:'answers_id', 'r2-15-again', '{"diet":"素","days":["sat"],"agree":false}') as second_id \gset
insert into expectations
select 'C a new key signs up again', (:'second_id' <> :'first_id') || ' ' || status, 'true confirmed'
from public.registrations where id = :'second_id';
reset role;

-- ---------------------------------------------------------------------------
-- E. An offer that has run out. Both gatherings have 3 seats: two confirmed
-- and one offered seat whose 24 hours are over. Only the waitlist differs.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.organizer_add_manual_participant(:'free_id', 'A', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'free_id', 'B', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'queued_id', 'A', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'queued_id', 'B', null, 'confirmed') \gset
-- Guests 20 and 21 take the third seat; 22 and 23 queue behind them.
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000020';
select public.register_for_event(:'free_id', 'r2-free-20') as free_20 \gset
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000021';
select public.register_for_event(:'queued_id', 'r2-queued-21') as queued_21 \gset
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000022';
select public.register_for_event(:'free_id', 'r2-free-22') \gset
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000023';
select public.register_for_event(:'queued_id', 'r2-queued-23') \gset
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000024';
select public.register_for_event(:'queued_id', 'r2-queued-24') \gset
-- 20 and 21 cancel: their seats are offered to 22 and 23. 24 still waits.
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000020';
select public.cancel_registration(:'free_20', 'r2-free-20-cancel');
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000021';
select public.cancel_registration(:'queued_21', 'r2-queued-21-cancel');

set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000025';
insert into expectations
select 'E a live offer holds its seat', string_agg(e.slug || ' ' || h.going || '/' || h.waitlisted || '/' || h.held, ', ' order by e.slug),
       'r2-free 2/0/3, r2-queued 2/1/3'
from public.event_headcounts(array[:'free_id', :'queued_id']::uuid[]) h join public.events e on e.id = h.event_id;

-- The offers run out.
reset role;
set local session_replication_role = replica;
update public.registrations set offered_at = now() - interval '25 hours', offer_expires_at = now() - interval '1 hour'
where event_id in (:'free_id', :'queued_id') and status = 'offered';
set local session_replication_role = origin;
set local role authenticated;
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000025';

insert into expectations
select 'E run out, nobody waiting: the seat counts as free; someone waiting: it is theirs and they no longer count as waiting',
       string_agg(e.slug || ' ' || h.going || '/' || h.waitlisted || '/' || h.held, ', ' order by e.slug),
       'r2-free 2/0/2, r2-queued 2/0/3'
from public.event_headcounts(array[:'free_id', :'queued_id']::uuid[]) h join public.events e on e.id = h.event_id;
reset role;
insert into expectations
select 'E counting changes nothing: the offers are still there', count(*)::text, '2'
from public.registrations where event_id in (:'free_id', :'queued_id') and status = 'offered';
set local role authenticated;
set local request.jwt.claim.sub = 'a0000000-0000-4000-8000-000000000025';

-- What the engine then does with a new sign-up must match what held said.
select public.register_for_event(:'free_id', 'r2-free-25') \gset
select public.register_for_event(:'queued_id', 'r2-queued-25') \gset
reset role;
insert into expectations
select 'E the engine agrees: a seat where held < capacity, the waitlist where held = capacity',
       string_agg(e.slug || ' ' || r.status, ', ' order by e.slug), 'r2-free confirmed, r2-queued waitlisted'
from public.registrations r join public.events e on e.id = r.event_id
where r.user_id = 'a0000000-0000-4000-8000-000000000025';
insert into expectations
select 'E after the sweep: the queued seat went to the next in line',
       string_agg(status::text, ',' order by waitlisted_at, id), 'offer_expired,offered,waitlisted'
from public.registrations where event_id = :'queued_id' and status in ('offer_expired', 'offered', 'waitlisted');
set local role anon;
insert into expectations
select 'E counts after the sweep', string_agg(e.slug || ' ' || h.going || '/' || h.waitlisted || '/' || h.held, ', ' order by e.slug),
       'r2-free 3/0/3, r2-queued 2/1/3'
from public.event_headcounts(array[:'free_id', :'queued_id']::uuid[]) h join public.events e on e.id = h.event_id;
reset role;

insert into expectations
select 'register_for_event: still authenticated only',
       has_function_privilege('authenticated', 'public.register_for_event(uuid,text,jsonb)', 'execute')
       || '/' || has_function_privilege('anon', 'public.register_for_event(uuid,text,jsonb)', 'execute'), 'true/false';

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'round 2 verification failed';
  end if;
  if (select count(*) from expectations) <> 30 then
    raise exception 'expected 30 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
\echo 'answers and offers: all checks passed'
rollback;
