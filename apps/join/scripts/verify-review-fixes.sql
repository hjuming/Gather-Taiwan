-- Checks for the PR #5 review fixes that live in the database:
--   20261228020000 register_for_event with sign-up answers
--   20261228010000 hosts can create sign-up questions
--   20261228040000 event_headcounts() reports held seats and waitlist
-- plus the access rules the app now relies on (who may create a gathering,
-- what a guest reads after an invite is revoked).
-- Self-asserting: a failed expectation aborts with an error. Runs in one
-- transaction and rolls back, leaving no data behind.
--   psql -f scripts/verify-review-fixes.sql
\set ON_ERROR_STOP on
\set QUIET on
begin;

create temp table expectations (label text, actual text, expected text) on commit drop;
grant all on expectations to anon, authenticated;

-- Runs one statement as the current role; 'ok' or the SQLSTATE it raised.
-- The statement's own changes are undone when it raises.
create function pg_temp.attempt(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

insert into auth.users (id) values
  ('a0000000-0000-4000-8000-00000000000a'), ('b0000000-0000-4000-8000-00000000000b'),
  ('c0000000-0000-4000-8000-00000000000c'), ('d0000000-0000-4000-8000-00000000000d'),
  ('e0000000-0000-4000-8000-00000000000e');
insert into public.users (id, email, display_name) values
  ('a0000000-0000-4000-8000-00000000000a', 'owner@test.invalid', 'Owner'),
  ('b0000000-0000-4000-8000-00000000000b', 'guest-b@test.invalid', 'Guest B'),
  ('c0000000-0000-4000-8000-00000000000c', 'guest-c@test.invalid', 'Guest C'),
  ('d0000000-0000-4000-8000-00000000000d', 'staff@test.invalid', 'Staff'),
  ('e0000000-0000-4000-8000-00000000000e', 'admin@test.invalid', 'Admin');
update public.users set email_verified_at = now() where id = 'b0000000-0000-4000-8000-00000000000b';

\set owner 'a0000000-0000-4000-8000-00000000000a'
\set guest_b 'b0000000-0000-4000-8000-00000000000b'
\set guest_c 'c0000000-0000-4000-8000-00000000000c'
\set staff 'd0000000-0000-4000-8000-00000000000d'
\set admin 'e0000000-0000-4000-8000-00000000000e'

set local role authenticated;
set local request.jwt.claim.sub = :'owner';
select public.create_organizer('review-org', 'Review Org') as org_id \gset
select public.add_organizer_member(:'org_id', :'staff', 'staff');
select public.add_organizer_member(:'org_id', :'admin', 'admin');

-- ---------------------------------------------------------------------------
-- Who may create a gathering: owner and admin, never staff.
-- ---------------------------------------------------------------------------
\set new_event 'insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity) values (''' :org_id ''', auth.uid(), ''review-'' || auth.uid(), ''T'', ''published'', ''unlisted'', ''Asia/Taipei'', now() + interval ''5 days'', now() + interval ''5 days 2 hours'', 3, true)'

insert into expectations select 'owner creates a gathering', pg_temp.attempt(:'new_event'), 'ok';
set local request.jwt.claim.sub = :'admin';
insert into expectations select 'admin creates a gathering', pg_temp.attempt(:'new_event'), 'ok';
set local request.jwt.claim.sub = :'staff';
insert into expectations select 'staff is refused', pg_temp.attempt(:'new_event'), '42501';
insert into expectations
select 'staff still reads the organizer''s gatherings', count(*)::text, '2' from public.events where organizer_id = :'org_id';
-- What the create form asks: the caller's owner/admin memberships.
insert into expectations
select 'staff has no identity to create under', count(*)::text, '0'
from public.organizer_members where user_id = auth.uid() and role in ('owner', 'admin') and revoked_at is null;
set local request.jwt.claim.sub = :'guest_b';
insert into expectations select 'a stranger is refused', pg_temp.attempt(:'new_event'), '42501';

set local request.jwt.claim.sub = :'owner';
select id as event_id from public.events where slug = 'review-' || :'owner' \gset

-- ---------------------------------------------------------------------------
-- Sign-up questions: hosts create them, guests read them and answer them.
-- ---------------------------------------------------------------------------
\set new_field 'insert into public.event_fields (event_id, field_key, label, field_type, is_required, position) values (''' :event_id ''', ''diet'', ''Diet'', ''short_text'', true, 1), (''' :event_id ''', ''note'', ''Note'', ''long_text'', false, 2)'

set local request.jwt.claim.sub = :'staff';
insert into expectations select 'staff cannot add a question', pg_temp.attempt(:'new_field'), '42501';
set local request.jwt.claim.sub = :'owner';
insert into expectations select 'the host adds questions', pg_temp.attempt(:'new_field'), 'ok';
insert into expectations
select 'a payment-proof question is still rejected',
       pg_temp.attempt('insert into public.event_fields (event_id, field_key, label, field_type, position) values (''' || :'event_id' || ''', ''payment_account'', ''匯款帳號末碼'', ''short_text'', 3)'),
       '23514';

set local request.jwt.claim.sub = :'guest_b';
insert into expectations
select 'a guest reads the questions in order', string_agg(field_key, ',' order by position), 'diet,note'
from public.event_fields where event_id = :'event_id';

insert into expectations
select 'no answers: refused', pg_temp.attempt('select public.register_for_event(''' || :'event_id' || ''', ''b-none'')'), '22023';
insert into expectations
select 'only the optional answer: refused',
       pg_temp.attempt('select public.register_for_event(''' || :'event_id' || ''', ''b-optional'', ''{"note":"hi"}'')'), '22023';
reset role;
insert into expectations
select 'a refused sign-up leaves nothing behind',
       (select count(*) from public.registrations where event_id = :'event_id')
       || '+' || (select count(*) from public.idempotency_requests where event_id = :'event_id')
       || '+' || (select count(*) from public.registration_answers where event_id = :'event_id'),
       '0+0+0';

set local role authenticated;
set local request.jwt.claim.sub = :'guest_b';
select public.register_for_event(:'event_id', 'b-1', '{"diet":"素食","note":"晚到","unknown":"x"}') as b_registration \gset
insert into expectations
select 'sending the same request again returns the same registration',
       (public.register_for_event(:'event_id', 'b-1', '{"diet":"素食","note":"晚到","unknown":"x"}') = :'b_registration')::text, 'true';
insert into expectations
select 'the same key with other answers is refused',
       pg_temp.attempt('select public.register_for_event(''' || :'event_id' || ''', ''b-1'', ''{"diet":"葷"}'')'), '23505';
insert into expectations
select 'a second sign-up under a new key is refused',
       pg_temp.attempt('select public.register_for_event(''' || :'event_id' || ''', ''b-2'', ''{"diet":"素食"}'')'), '23505';
reset role;
insert into expectations
select 'answers are stored once, for known questions only',
       string_agg(f.field_key || '=' || (a.answer_value #>> '{}'), ',' order by f.position), 'diet=素食,note=晚到'
from public.registration_answers a join public.event_fields f on f.id = a.event_field_id
where a.registration_id = :'b_registration' and a.event_id = :'event_id';
insert into expectations
select 'one registration, confirmed', string_agg(status::text, ','), 'confirmed'
from public.registrations where event_id = :'event_id';

-- ---------------------------------------------------------------------------
-- Held seats: offered and host-pending count against capacity (3).
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = :'owner';
select public.organizer_add_manual_participant(:'event_id', 'Walk-in', null, 'confirmed') \gset
select public.organizer_add_manual_participant(:'event_id', 'Walk-in 2', null, 'confirmed') \gset
set local request.jwt.claim.sub = :'guest_c';
insert into expectations
select 'a guest sees going, waitlisted and held', h.going || '/' || h.waitlisted || '/' || h.held, '3/0/3'
from public.event_headcounts(array[:'event_id']::uuid[]) h;
select public.register_for_event(:'event_id', 'c-1', '{"diet":"都吃"}') \gset
insert into expectations
select 'a full gathering waitlists the next sign-up', h.going || '/' || h.waitlisted || '/' || h.held, '3/1/3'
from public.event_headcounts(array[:'event_id']::uuid[]) h;
-- A guest cancels and the seat is offered to the waitlisted one: 2 are
-- going, but 3 seats are still spoken for.
set local request.jwt.claim.sub = :'guest_b';
select public.cancel_registration(:'b_registration', 'b-cancel');
set local request.jwt.claim.sub = :'guest_c';
insert into expectations
select 'an offered seat is held but not yet going',
       (select status::text from public.registrations where event_id = :'event_id' and user_id = auth.uid())
       || ' ' || h.going || '/' || h.waitlisted || '/' || h.held, 'offered 2/0/3'
from public.event_headcounts(array[:'event_id']::uuid[]) h;
-- going (2) < capacity (3), yet the engine waitlists: held is what decides.
set local request.jwt.claim.sub = :'admin';
select public.register_for_event(:'event_id', 'e-1', '{"diet":"都吃"}') \gset
insert into expectations
select 'with held = capacity the next sign-up is waitlisted, as the page predicts', status::text, 'waitlisted'
from public.registrations where event_id = :'event_id' and user_id = auth.uid();
insert into expectations
select 'held does not count the waitlist', h.going || '/' || h.waitlisted || '/' || h.held, '2/1/3'
from public.event_headcounts(array[:'event_id']::uuid[]) h;
reset request.jwt.claim.sub;
set local role anon;
insert into expectations
select 'anon may call it and sees the same', h.going || '/' || h.waitlisted || '/' || h.held, '2/1/3'
from public.event_headcounts(array[:'event_id']::uuid[]) h;
insert into expectations
select 'more than 100 ids still returns nothing', count(*)::text, '0'
from public.event_headcounts(array_fill(:'event_id'::uuid, array[101]));

-- ---------------------------------------------------------------------------
-- A private gathering after the invite is revoked: the guest keeps their own
-- registration row but can no longer read the event, its count or questions.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = :'owner';
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, roster_show_capacity)
values (:'org_id', :'owner', 'review-private', 'Private', 'published', 'private', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', true);
select id as private_id from public.events where slug = 'review-private' \gset
select public.create_event_invite(:'private_id', 'verified_email', 'guest-b@test.invalid');

set local request.jwt.claim.sub = :'guest_b';
insert into expectations
select 'invited: reads the event and its count',
       (select count(*) from public.events where id = :'private_id') || '+' || (select count(*) from public.event_headcounts(array[:'private_id']::uuid[])), '1+1';
select public.register_for_event(:'private_id', 'b-private') \gset

reset role;
select id as invite_id from public.event_invitees where event_id = :'private_id' \gset
set local role authenticated;
set local request.jwt.claim.sub = :'owner';
select public.revoke_event_invite(:'invite_id');

set local request.jwt.claim.sub = :'guest_b';
insert into expectations
select 'revoked: own registration still readable, event/count/questions are not',
       (select count(*) from public.registrations where event_id = :'private_id')
       || '+' || (select count(*) from public.events where id = :'private_id')
       || '+' || (select count(*) from public.event_headcounts(array[:'private_id']::uuid[]))
       || '+' || (select count(*) from public.event_fields where event_id = :'private_id'),
       '1+0+0+0';
-- The home page's query: registrations joined to events. The hidden event
-- must come back as "no event", not as an error.
insert into expectations
select 'the joined read returns the row with a null event',
       string_agg(case when e.id is null then 'null' else 'event' end, ','), 'null'
from public.registrations r left join public.events e on e.id = r.event_id
where r.user_id = auth.uid() and r.status in ('offered', 'pending_organizer_confirmation', 'confirmed', 'waitlisted');

reset role;
-- Replacing register_for_event must not have widened who can call it.
insert into expectations
select 'register_for_event: authenticated only',
       has_function_privilege('authenticated', 'public.register_for_event(uuid,text,jsonb)', 'execute')
       || '/' || has_function_privilege('anon', 'public.register_for_event(uuid,text,jsonb)', 'execute'), 'true/false';
insert into expectations
select 'the constraint helper stays closed to anon',
       has_function_privilege('authenticated', 'public.is_prohibited_payment_proof_field_name(text)', 'execute')
       || '/' || has_function_privilege('anon', 'public.is_prohibited_payment_proof_field_name(text)', 'execute'), 'true/false';

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'review-fix verification failed';
  end if;
  if (select count(*) from expectations) <> 30 then
    raise exception 'expected 30 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
\echo 'review fixes: all checks passed'
rollback;
