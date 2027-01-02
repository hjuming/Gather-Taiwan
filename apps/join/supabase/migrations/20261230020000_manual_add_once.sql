-- organizer_add_manual_participant_once(): the same "add this guest"
-- request, sent again, makes one entry.
--
-- A host who never got an answer to "add" cannot tell whether the guest
-- is on the list. With a request key the database can: the first request
-- with a key adds the entry and records it; the same request arriving
-- again returns that entry. Names are not keys. Two different requests
-- may add two guests with the same name, as the owner ruled.
--
-- The work itself is still organizer_add_manual_participant(), unchanged,
-- including its authorization and seat rules. The event row is locked
-- first, so two copies of a request cannot both find the key unused, and
-- a refused add leaves no record behind (same transaction).
--
-- Forward-only: adds a function, changes no existing one and no data.

create function public.organizer_add_manual_participant_once(
  p_event_id uuid,
  p_display_name text,
  p_contact text,
  p_status public.registration_status,
  p_idempotency_key text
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
  existing public.idempotency_requests%rowtype;
  new_registration_id uuid;
begin
  if v_actor_user_id is null then
    raise exception 'authenticated user required' using errcode = '42501';
  end if;
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then
    raise exception 'idempotency key required' using errcode = '22023';
  end if;

  perform 1 from public.events where id = p_event_id for update;
  if not found then
    raise exception 'event not found' using errcode = 'P0002';
  end if;

  v_key_hash := encode(digest(p_idempotency_key, 'sha256'), 'hex');
  v_fingerprint := encode(digest(
    p_event_id::text || '|' || btrim(coalesce(p_display_name, '')) || '|'
      || btrim(coalesce(p_contact, '')) || '|' || coalesce(p_status::text, ''),
    'sha256'
  ), 'hex');

  select * into existing
  from public.idempotency_requests
  where idempotency_requests.actor_user_id = v_actor_user_id
    and operation = 'organizer_add_manual_participant'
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

  insert into public.idempotency_requests (
    actor_user_id, operation, key_hash, event_id, request_fingerprint
  ) values (
    v_actor_user_id, 'organizer_add_manual_participant', v_key_hash, p_event_id, v_fingerprint
  );

  new_registration_id := public.organizer_add_manual_participant(
    p_event_id, p_display_name, p_contact, p_status
  );

  update public.idempotency_requests
  set result_registration_id = new_registration_id, response_status = 201,
      response_body = jsonb_build_object('registration_id', new_registration_id),
      completed_at = statement_timestamp()
  where idempotency_requests.actor_user_id = v_actor_user_id
    and operation = 'organizer_add_manual_participant'
    and idempotency_requests.key_hash = v_key_hash;

  return new_registration_id;
end;
$$;

revoke all on function public.organizer_add_manual_participant_once(
  uuid, text, text, public.registration_status, text
) from public, anon, authenticated;
grant execute on function public.organizer_add_manual_participant_once(
  uuid, text, text, public.registration_status, text
) to authenticated;
