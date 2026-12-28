-- Fix: registering with sign-up answers never worked.
--
-- register_for_event (last defined in 20260805240000_p1_09_13_payment_and_age)
-- had two faults on the path taken when p_answers is not empty:
--
--   1. It declared a PL/pgSQL variable named field_key and compared it with
--      event_fields.field_key: SQLSTATE 42702, column reference
--      field_key is ambiguous.
--   2. Its insert into registration_answers left out event_id, which
--      20260802160000_p1_02_registration_guardrails made NOT NULL (it is
--      half of both composite foreign keys): SQLSTATE 23502.
--
-- So an event with a required custom field could not be joined at all.
--
-- The body below is that definition verbatim except that the loop variable
-- is now v_field_key (four occurrences) and the answer insert also writes
-- event_id = p_event_id. Seat, pool, invite, age, blocklist, idempotency
-- and outbox logic are untouched. Signature, return type, security
-- definer, search_path, ownership and grants are unchanged: replacing a
-- function in place keeps its existing ACL.

create or replace function public.register_for_event(
  p_event_id uuid,
  p_idempotency_key text,
  p_answers jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_actor_user_id uuid := auth.uid();
  v_key_hash text;
  v_fingerprint text;
  existing record;
  event_row public.events%rowtype;
  registrant_birth_date date;
  target_pool public.seat_pool;
  held_count integer;
  effective_capacity integer;
  new_status public.registration_status;
  new_registration_id uuid;
  new_transition_version bigint := 1;
  v_field_key text;
begin
  if v_actor_user_id is null then
    raise exception 'authenticated user required' using errcode = '42501';
  end if;
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then
    raise exception 'idempotency key required' using errcode = '22023';
  end if;

  v_key_hash := encode(digest(p_idempotency_key, 'sha256'), 'hex');
  v_fingerprint := encode(digest(p_event_id::text || '|' || coalesce(p_answers::text, ''), 'sha256'), 'hex');

  select * into existing
  from public.idempotency_requests
  where idempotency_requests.actor_user_id = v_actor_user_id
    and operation = 'register_for_event'
    and idempotency_requests.key_hash = v_key_hash
  for update;

  if found then
    if existing.request_fingerprint <> v_fingerprint then
      raise exception 'idempotency key reused with a different request' using errcode = '23505';
    end if;
    if existing.completed_at is not null then
      return existing.result_registration_id;
    end if;
    raise exception 'a request with this idempotency key is already in progress' using errcode = '55P03';
  end if;

  select * into event_row from public.events where id = p_event_id for update;
  if not found then
    raise exception 'event not found' using errcode = 'P0002';
  end if;

  insert into public.idempotency_requests (
    actor_user_id, operation, key_hash, event_id, request_fingerprint
  ) values (
    v_actor_user_id, 'register_for_event', v_key_hash, p_event_id, v_fingerprint
  );

  perform public.sweep_event_locked(p_event_id);
  select * into event_row from public.events where id = p_event_id;

  if not public.event_registration_is_open(p_event_id) then
    raise exception 'registration is not open for this event' using errcode = '55000';
  end if;

  if event_row.invite_only and not public.is_event_invitee(p_event_id, v_actor_user_id) then
    raise exception 'this event requires an invitation' using errcode = '42501';
  end if;

  if event_row.min_age is not null then
    select birth_date into registrant_birth_date from public.users where id = v_actor_user_id;
    if registrant_birth_date is null then
      raise exception 'a birth date is required to register for this event' using errcode = '22023';
    end if;
    if public.compute_age(registrant_birth_date, event_row.starts_at::date) < event_row.min_age then
      raise exception 'registrant does not meet this event''s minimum age' using errcode = '42501';
    end if;
  end if;

  if exists (
    select 1 from public.event_blocklist
    where event_id = p_event_id and user_id = v_actor_user_id
  ) then
    raise exception 'registration is not available' using errcode = '42501';
  end if;

  if exists (
    select 1 from public.registrations
    where event_id = p_event_id and user_id = v_actor_user_id
      and status in ('offered', 'pending_organizer_confirmation', 'confirmed', 'waitlisted')
  ) then
    raise exception 'an active registration already exists' using errcode = '23505';
  end if;

  if event_row.capacity is null then
    target_pool := 'public';
    effective_capacity := null;
  elsif event_row.invite_pool_released_at is null and event_row.invite_reserved_seats is not null then
    if public.is_event_invitee(p_event_id, v_actor_user_id) then
      target_pool := 'invite';
      effective_capacity := event_row.invite_reserved_seats;
    else
      target_pool := 'public';
      effective_capacity := event_row.capacity - event_row.invite_reserved_seats;
    end if;
  else
    target_pool := 'public';
    effective_capacity := event_row.capacity;
  end if;

  if effective_capacity is null then
    new_status := case event_row.confirmation_mode
      when 'instant' then 'confirmed'
      else 'pending_organizer_confirmation'
    end;
  else
    if event_row.capacity is not null
      and event_row.invite_pool_released_at is not null
      and event_row.invite_reserved_seats is not null
    then
      select count(*) into held_count
      from public.registrations
      where event_id = p_event_id
        and status in ('offered', 'pending_organizer_confirmation', 'confirmed');
    else
      select count(*) into held_count
      from public.registrations
      where event_id = p_event_id
        and seat_pool = target_pool
        and status in ('offered', 'pending_organizer_confirmation', 'confirmed');
    end if;

    if held_count < effective_capacity then
      new_status := case event_row.confirmation_mode
        when 'instant' then 'confirmed'
        else 'pending_organizer_confirmation'
      end;
    else
      new_status := 'waitlisted';
    end if;
  end if;

  insert into public.registrations (
    event_id, user_id, status, seats, seat_pool, waitlisted_at,
    display_name_snapshot, public_bio_snapshot
  )
  select
    p_event_id, v_actor_user_id, new_status, 1, target_pool,
    case when new_status = 'waitlisted' then statement_timestamp() else null end,
    u.display_name, u.public_bio
  from public.users u where u.id = v_actor_user_id
  returning id into new_registration_id;

  if p_answers is not null and p_answers <> '{}'::jsonb then
    for v_field_key in select jsonb_object_keys(p_answers)
    loop
      insert into public.registration_answers (registration_id, event_id, event_field_id, answer_value)
      select new_registration_id, p_event_id, ef.id, p_answers -> v_field_key
      from public.event_fields ef
      where ef.event_id = p_event_id and ef.field_key = v_field_key;
    end loop;

    if exists (
      select 1 from public.event_fields ef
      where ef.event_id = p_event_id and ef.is_required
        and not exists (
          select 1 from public.registration_answers ra
          where ra.registration_id = new_registration_id and ra.event_field_id = ef.id
        )
    ) then
      raise exception 'a required field is missing an answer' using errcode = '22023';
    end if;
  elsif exists (select 1 from public.event_fields where event_id = p_event_id and is_required) then
    raise exception 'a required field is missing an answer' using errcode = '22023';
  end if;

  perform public.emit_registration_event(
    new_registration_id, p_event_id, v_actor_user_id, new_transition_version,
    'registration.' || new_status::text, v_actor_user_id, 'registration.created',
    '{}'::jsonb, jsonb_build_object('status', new_status)
  );

  update public.idempotency_requests
  set result_registration_id = new_registration_id, response_status = 201,
      response_body = jsonb_build_object('registration_id', new_registration_id, 'status', new_status),
      completed_at = statement_timestamp()
  where idempotency_requests.actor_user_id = v_actor_user_id
    and operation = 'register_for_event'
    and idempotency_requests.key_hash = v_key_hash;

  return new_registration_id;
end;
$$;
