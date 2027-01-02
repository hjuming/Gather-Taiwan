#!/usr/bin/env bash
# Seat consistency under concurrent sign-ups and cancellations, on a gathering
# with a required sign-up question (the path fixed in 20261228020000).
# Uses the PG* environment of a throwaway database that already has the
# migrations applied; creates its own rows and deletes them again.
#   bash scripts/verify-seat-race.sh
set -euo pipefail

CAPACITY=3
GUESTS=12
run() { psql -X -q -At -v ON_ERROR_STOP=1 "$@"; }
uid() { printf 'f0000000-0000-4000-8000-%012d' "$1"; }
HOST_ID=$(uid 0)

cleanup() {
  # Triggers off: the owner-count guard would refuse removing the test organizer's only owner.
  run <<SQL
set session_replication_role = replica;
delete from public.outbox_events where event_id in (select id from public.events where slug = 'seat-race');
delete from public.idempotency_requests where event_id in (select id from public.events where slug = 'seat-race');
delete from public.notifications where event_id in (select id from public.events where slug = 'seat-race');
delete from public.registration_answers where event_id in (select id from public.events where slug = 'seat-race');
delete from public.registrations where event_id in (select id from public.events where slug = 'seat-race');
delete from public.event_fields where event_id in (select id from public.events where slug = 'seat-race');
delete from public.audit_logs where event_id in (select id from public.events where slug = 'seat-race')
  or organizer_id in (select id from public.organizers where slug = 'seat-race-org');
delete from public.events where slug = 'seat-race';
delete from public.organizer_members where organizer_id in (select id from public.organizers where slug = 'seat-race-org');
delete from public.organizers where slug = 'seat-race-org';
delete from public.users where id::text like 'f0000000-0000-4000-8000-%';
delete from auth.users where id::text like 'f0000000-0000-4000-8000-%';
SQL
}
cleanup
trap cleanup EXIT

run <<SQL
insert into auth.users (id) select ('f0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(0, $GUESTS) n;
insert into public.users (id, email, display_name)
select ('f0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'race-' || n || '@test.invalid', 'Race ' || n from generate_series(0, $GUESTS) n;
set role authenticated;
set request.jwt.claim.sub = '$HOST_ID';
select public.create_organizer('seat-race-org', 'Seat Race') \gset
insert into public.events (organizer_id, created_by_user_id, slug, title, status, visibility, timezone, starts_at, ends_at, capacity)
select id, '$HOST_ID', 'seat-race', 'Seat race', 'published', 'unlisted', 'Asia/Taipei', now() + interval '5 days', now() + interval '5 days 2 hours', $CAPACITY
from public.organizers where slug = 'seat-race-org';
insert into public.event_fields (event_id, field_key, label, field_type, is_required, position)
select id, 'diet', 'Diet', 'short_text', true, 1 from public.events where slug = 'seat-race';
SQL
EVENT_ID=$(run -c "select id from public.events where slug = 'seat-race'")

# One call as one guest; retried on deadlock or serialization failure, which
# the engine documents as the caller's job. A third argument names the
# refusals this call is allowed to meet (a pattern on the error text); any
# other failure fails the run.
as_guest() {
  local guest=$1 sql=$2 allowed=${3:-} attempt out
  for attempt in 1 2 3 4 5 6; do
    if out=$(psql -X -q -At -v ON_ERROR_STOP=1 -c "set role authenticated" -c "set request.jwt.claim.sub = '$(uid "$guest")'" -c "$sql" 2>&1); then
      return 0
    fi
    if [ -n "$allowed" ] && grep -qE "$allowed" <<<"$out"; then return 0; fi
    grep -qE 'deadlock detected|could not serialize' <<<"$out" || { echo "guest $guest: $out" >&2; return 1; }
    sleep "0.$attempt"
  done
  echo "guest $guest: still failing after retries" >&2
  return 1
}
register() { as_guest "$1" "select public.register_for_event('$EVENT_ID', 'race-$1-$2', '{\"diet\":\"guest $1\"}')" "${3:-}"; }
# Of two identical requests in flight, the second is refused in one of
# these ways and nothing else.
TWIN='already in progress|duplicate key value violates unique constraint "idempotency_requests'
# Waits for every background call; any that failed fails the run.
settle() {
  local what=$1 pid failed=0
  shift
  for pid in "$@"; do wait "$pid" || failed=1; done
  [ "$failed" = 0 ] || { echo "$what: a call failed in a way that is not expected" >&2; exit 1; }
}

check() {
  run -v label="$1" -v capacity=$CAPACITY -v event="$EVENT_ID" <<'SQL'
\o /dev/null
create function pg_temp.must(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'seat race: %', p_what; end if;
end $$;
\o
select :'label' || ': held ' || held || ', waitlisted ' || waitlisted || ', cancelled ' || cancelled || ', answers ' || answers
from (
  select
    count(*) filter (where status in ('offered', 'pending_organizer_confirmation', 'confirmed')) as held,
    count(*) filter (where status = 'waitlisted') as waitlisted,
    count(*) filter (where status = 'cancelled') as cancelled,
    (select count(*) from public.registration_answers a where a.event_id = :'event') as answers
  from public.registrations where event_id = :'event'
) totals;
\o /dev/null
select pg_temp.must(count(*) <= :capacity, 'more seats held than the capacity')
from public.registrations where event_id = :'event' and status in ('offered', 'pending_organizer_confirmation', 'confirmed');
select pg_temp.must(not exists (
  select 1 from public.registrations
  where event_id = :'event' and status in ('offered', 'pending_organizer_confirmation', 'confirmed', 'waitlisted')
    -- Entries the host typed in have no account; two of them are two guests.
    and user_id is not null
  group by user_id having count(*) > 1), 'someone holds two active registrations');
select pg_temp.must(
  (select count(*) from public.registrations where event_id = :'event')
  = (select count(*) from public.registration_answers where event_id = :'event'),
  'a registration is missing its answer, or an answer its registration');
-- Nobody waits while a seat is free.
select pg_temp.must(
  (select count(*) from public.registrations where event_id = :'event' and status = 'waitlisted') = 0
  or (select count(*) from public.registrations where event_id = :'event'
      and status in ('offered', 'pending_organizer_confirmation', 'confirmed')) = :capacity,
  'someone is waitlisted while a seat is free');
SQL
}

# 1. Everyone signs up at once, each request sent twice at the same moment.
# Of two identical in-flight requests the engine lets one through and
# refuses the other (23505 or 55P03); neither may create a second row.
pids=()
for guest in $(seq 1 $GUESTS); do
  register "$guest" a "$TWIN" &
  pids+=($!)
  register "$guest" a "$TWIN" &
  pids+=($!)
done
settle "concurrent sign-ups" "${pids[@]}"
check "after $GUESTS concurrent sign-ups (each sent twice)"
# Sent again afterwards, the same request returns the registration it made.
for guest in $(seq 1 $GUESTS); do
  register "$guest" a || { echo "replay failed for guest $guest" >&2; exit 1; }
done
check "after replaying every sign-up"
[ "$(run -c "select count(*) from public.registrations where event_id = '$EVENT_ID'")" = "$GUESTS" ] \
  || { echo "expected exactly $GUESTS registrations" >&2; exit 1; }
[ "$(run -c "select count(*) from public.registrations where event_id = '$EVENT_ID' and status = 'confirmed'")" = "$CAPACITY" ] \
  || { echo "expected exactly $CAPACITY confirmed" >&2; exit 1; }

# 2. Half cancel while the same people's cancellations are sent twice.
pids=()
for guest in $(seq 1 2 $GUESTS); do
  id=$(run -c "select id from public.registrations where event_id = '$EVENT_ID' and user_id = '$(uid "$guest")'")
  as_guest "$guest" "select public.cancel_registration('$id', 'race-cancel-$guest')" "$TWIN" &
  pids+=($!)
  as_guest "$guest" "select public.cancel_registration('$id', 'race-cancel-$guest')" "$TWIN" &
  pids+=($!)
done
settle "concurrent cancellations" "${pids[@]}"
[ "$(run -c "select count(*) from public.registrations where event_id = '$EVENT_ID' and status = 'cancelled'")" = "$((GUESTS / 2))" ] \
  || { echo "expected exactly $((GUESTS / 2)) cancelled" >&2; exit 1; }
check "after $((GUESTS / 2)) concurrent cancellations (each sent twice)"

# 3. The ones who left sign up again while others are still cancelling.
pids=()
for guest in $(seq 1 2 $GUESTS); do register "$guest" b & pids+=($!); done
for guest in 2 4; do
  id=$(run -c "select id from public.registrations where event_id = '$EVENT_ID' and user_id = '$(uid "$guest")' and status in ('offered','confirmed','waitlisted')")
  as_guest "$guest" "select public.cancel_registration('$id', 'race-cancel-$guest')" & pids+=($!)
done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
[ "$failed" = 0 ] || { echo "a mixed call failed" >&2; exit 1; }
check "after mixed sign-ups and cancellations"

# 4. The host's "add this guest" request arrives four times at once
# (20261230020000): one entry, and a later copy returns that entry.
pids=()
for copy in 1 2 3 4; do
  as_guest 0 "select public.organizer_add_manual_participant_once('$EVENT_ID', 'Walk-in', null, 'confirmed', 'race-add')" "$TWIN" &
  pids+=($!)
done
settle "concurrent manual adds" "${pids[@]}"
as_guest 0 "select public.organizer_add_manual_participant_once('$EVENT_ID', 'Walk-in', null, 'confirmed', 'race-add')"
as_guest 0 "select public.organizer_add_manual_participant_once('$EVENT_ID', 'Walk-in', null, 'confirmed', 'race-add-another')"
[ "$(run -c "select count(*) from public.registrations where event_id = '$EVENT_ID' and manual_display_name = 'Walk-in'")" = 2 ] \
  || { echo "expected one entry per request key: two in all" >&2; exit 1; }
# The general check does not apply from here on: it expects an answer per
# entry, and entries the host types in have none.
[ "$(run -c "select count(*) <= $CAPACITY from public.registrations where event_id = '$EVENT_ID' and status in ('offered','pending_organizer_confirmation','confirmed')")" = t ] \
  || { echo "more seats held than the capacity after the manual adds" >&2; exit 1; }
echo "after the same manual add sent four times at once: one entry per request key"

echo "seat race: all checks passed"
