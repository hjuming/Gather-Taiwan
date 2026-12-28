-- Checks for 20261228070000 (third review round of PR #5): a choice question
-- without a usable option list accepts nothing, and "blank" means what the
-- form's trim() means. Self-asserting; one transaction, rolled back.
--   psql -f scripts/verify-answer-edge-cases.sql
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
select ('b0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(0, 40) n;
insert into public.users (id, email, display_name)
select ('b0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'r3-' || n || '@test.invalid', 'R3 ' || n
from generate_series(0, 40) n;
\set host 'b0000000-0000-4000-8000-000000000000'

-- The host, as a signed-in user, makes one gathering per question.
set local role authenticated;
set local request.jwt.claim.sub = :'host';
select public.create_organizer('r3-org', 'R3 Org') as org_id \gset
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity, roster_show_capacity)
select :'org_id', :'host', slug, slug, 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', null, true
from unnest(array['r3-single-null', 'r3-multi-null', 'r3-text', 'r3-single-empty', 'r3-single-object', 'r3-multi-mixed', 'r3-bool', 'r3-single-ok']) slug;
insert into public.event_fields (event_id, field_key, label, field_type, is_required, options, position)
select e.id, 'qq', 'Q', f.field_type::public.event_field_type, true, f.options, 1
from (values
  ('r3-single-null', 'single_choice', null::jsonb),
  ('r3-multi-null', 'multiple_choice', null::jsonb),
  ('r3-text', 'short_text', null::jsonb),
  ('r3-single-empty', 'single_choice', '[]'::jsonb),
  ('r3-single-object', 'single_choice', '{"a":"b"}'::jsonb),
  ('r3-multi-mixed', 'multiple_choice', '["sat", 7, null]'::jsonb),
  ('r3-bool', 'boolean', null::jsonb),
  ('r3-single-ok', 'single_choice', '["self","lift"]'::jsonb)
) f(slug, field_type, options) join public.events e on e.slug = f.slug;

-- Each row: gathering, the answer sent for "qq", the SQLSTATE expected.
create temp table cases (n integer, slug text, label text, answer jsonb, expected text) on commit drop;
grant all on cases to authenticated;
insert into cases values
  (1,  'r3-single-null',   'single choice, options NULL: any string',        '"anything"', '22023'),
  (2,  'r3-multi-null',    'multiple choice, options NULL: any strings',     '["a","b"]', '22023'),
  (3,  'r3-text',          'required text: only U+FEFF',                     to_jsonb(chr(65279)), '22023'),
  (4,  'r3-text',          'required text: every character trim() removes',  to_jsonb(
        chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760)
        || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198)
        || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239)
        || chr(8287) || chr(12288) || chr(65279)), '22023'),
  (5,  'r3-single-empty',  'single choice, options []',                      '"anything"', '22023'),
  (6,  'r3-single-object', 'single choice, options not a list',              '"b"', '22023'),
  (7,  'r3-multi-mixed',   'multiple choice: a non-string option is not selectable', '[7]', '22023'),
  (8,  'r3-multi-mixed',   'multiple choice: null inside the answer',        '["sat", null]', '22023'),
  (9,  'r3-single-ok',     'single choice: not one of the options',          '"taxi"', '22023'),
  (10, 'r3-text',          'text that trim() keeps (zero-width space U+200B) is an answer', to_jsonb(chr(8203)), 'ok'),
  (11, 'r3-text',          'text with blanks around it is an answer',        to_jsonb(chr(65279) || '素' || chr(12288)), 'ok'),
  (12, 'r3-multi-mixed',   'multiple choice: a listed string option',        '["sat"]', 'ok'),
  (13, 'r3-bool',          'required yes/no: false is an answer',            'false', 'ok'),
  (14, 'r3-single-ok',     'single choice: one of the options',              '"lift"', 'ok');

do $$
declare
  c record;
begin
  for c in select * from cases order by n loop
    perform set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-' || lpad(c.n::text, 12, '0'), true);
    insert into expectations values (
      'D' || c.n || ' ' || c.label,
      pg_temp.attempt(format('select public.register_for_event(%L, %L, %L::jsonb)',
        (select id from public.events where slug = c.slug), 'r3-' || c.n, jsonb_build_object('qq', c.answer))),
      c.expected);
  end loop;
end $$;

reset role;
insert into expectations
select 'refused sign-ups leave nothing behind: ' || kind, string_agg(e.slug || '=' || n, ', ' order by e.slug),
       'r3-bool=1, r3-multi-mixed=1, r3-multi-null=0, r3-single-empty=0, r3-single-null=0, r3-single-object=0, r3-single-ok=1, r3-text=2'
from public.events e
cross join lateral (
  values
    ('registrations', (select count(*) from public.registrations r where r.event_id = e.id)),
    ('answers', (select count(*) from public.registration_answers a where a.event_id = e.id)),
    ('idempotency keys', (select count(*) from public.idempotency_requests i where i.event_id = e.id)),
    ('outbox events', (select count(*) from public.outbox_events o where o.event_id = e.id))
) counted(kind, n)
where e.slug like 'r3-%'
group by kind;
insert into expectations
select 'false is stored as false', a.answer_value::text, 'false'
from public.registration_answers a join public.events e on e.id = a.event_id where e.slug = 'r3-bool';
insert into expectations
select 'register_for_event: still authenticated only, owner and settings as before',
       has_function_privilege('authenticated', p.oid, 'execute') || '/' || has_function_privilege('anon', p.oid, 'execute')
       || ' ' || p.prosecdef || ' ' || array_to_string(p.proconfig, ';'),
       'true/false true search_path=pg_catalog, public, extensions'
from pg_proc p where p.oid = 'public.register_for_event(uuid,text,jsonb)'::regprocedure;

\set QUIET off
select label, actual, expected, actual = expected as pass from expectations;
do $$
begin
  if exists (select 1 from expectations where actual is distinct from expected) then
    raise exception 'answer edge-case verification failed';
  end if;
  if (select count(*) from expectations) <> 20 then
    raise exception 'expected 20 checks to run, ran %', (select count(*) from expectations);
  end if;
end $$;
\echo 'answer edge cases: all checks passed'
rollback;
