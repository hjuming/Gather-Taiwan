-- register_for_event: two gaps left by 20261228050000.
--
-- 1. A choice question whose options are missing accepted any answer. The
--    fit test compared against the options; with options NULL the result
--    was NULL, and "if not NULL" does not raise. The test is now
--    "is not true", so an answer is stored only when it is positively one
--    of the question's options. Options that are NULL, empty, not a list,
--    or not strings therefore accept nothing: 22023.
-- 2. "Blank" covered ASCII whitespace, U+00A0 and U+3000 only, so a
--    required text answered with U+FEFF alone was accepted. Blank is now
--    exactly what the form's trim() removes (the ECMAScript WhiteSpace and
--    LineTerminator sets), so both sides agree on every string.
--
-- Everything else is 20261228050000 verbatim. A refusal raises, undoing the
-- registration row with the rest of the transaction. Replacing a function
-- in place keeps its owner and ACL.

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
  field_row record;
  v_answer jsonb;
  v_fits boolean;
  -- What String.prototype.trim() removes: the form trims before judging.
  v_blank constant text :=
    chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760)
    || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198)
    || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239)
    || chr(8287) || chr(12288) || chr(65279);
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

  -- One pass over the gathering's questions, judging each answer the way
  -- the sign-up form does (src/lib/event-fields.ts). Keys that match no
  -- question are ignored, as before.
  for field_row in
    select id, field_key, field_type, is_required, options
    from public.event_fields
    where event_id = p_event_id
    order by position, id
  loop
    v_answer := coalesce(p_answers, '{}'::jsonb) -> field_row.field_key;

    -- Not an answer: absent, JSON null, text that trims to nothing, or an
    -- empty list.
    if v_answer is null
      or jsonb_typeof(v_answer) = 'null'
      or (jsonb_typeof(v_answer) = 'string' and btrim(v_answer #>> '{}', v_blank) = '')
      or (jsonb_typeof(v_answer) = 'array' and jsonb_array_length(v_answer) = 0)
    then
      if field_row.is_required then
        raise exception 'a required field is missing an answer' using errcode = '22023';
      end if;
      continue;
    end if;

    v_fits := case field_row.field_type
      when 'short_text' then jsonb_typeof(v_answer) = 'string'
      when 'long_text' then jsonb_typeof(v_answer) = 'string'
      when 'boolean' then jsonb_typeof(v_answer) = 'boolean'
      when 'single_choice' then
        jsonb_typeof(v_answer) = 'string'
        and jsonb_typeof(field_row.options) = 'array'
        and field_row.options @> jsonb_build_array(v_answer)
      when 'multiple_choice' then
        jsonb_typeof(v_answer) = 'array'
        and jsonb_typeof(field_row.options) = 'array'
        and not exists (
          select 1 from jsonb_array_elements(v_answer) as chosen(value)
          where jsonb_typeof(chosen.value) <> 'string'
            or not field_row.options @> jsonb_build_array(chosen.value)
        )
      else false
    end;
    -- "is not true": a comparison against missing options is NULL, not false.
    if v_fits is not true then
      raise exception 'an answer does not fit its field' using errcode = '22023';
    end if;

    insert into public.registration_answers (registration_id, event_id, event_field_id, answer_value)
    values (new_registration_id, p_event_id, field_row.id, v_answer);
  end loop;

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
