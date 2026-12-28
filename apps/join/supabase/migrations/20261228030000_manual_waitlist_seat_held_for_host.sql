-- A waiting entry without an account does not take a freed seat as an
-- attendee on its own: the seat is held for the host to confirm or release.
--
-- Owner ruling, 2026-12-28: 「先留位給主辦確認｜主辦可確認或釋出，釋出再依序遞補，
-- 不自動算出席。」
--
-- Since 20260815060000, when a seat came free and the first in line was an
-- entry the host had typed in, promotion marked it confirmed at once.
-- Nobody had said that person was coming. Now:
--
-- 1. promote_next_waitlisted_locked_core(): the same entry, in the same
--    strict FIFO position, moves to pending_organizer_confirmation. It
--    holds the seat (so nobody behind it jumps ahead) and waits for the
--    host. Entries with an account are offered the seat exactly as before.
-- 2. organizer_add_manual_participant() / organizer_edit_manual_participant():
--    when the host adds or sets an entry as confirmed, the host's
--    confirmation is already given, so an entry that got the seat this way
--    is confirmed in the same call. Their outcomes are unchanged.
-- 3. organizer_release_manual_hold() is new: it gives up a held seat and
--    offers it to the next in line. It works only while the entry is still
--    awaiting confirmation; otherwise it refuses (55000), so a page that is
--    behind cannot remove a guest who was confirmed in the meantime.
--    organizer_remove_manual_participant() is untouched.
--
-- No existing row is changed: entries already confirmed stay confirmed.
-- Replacing a function in place keeps its owner and ACL.

create or replace function public.promote_next_waitlisted_locked_core(
  p_event_id uuid,
  p_freed_pool public.seat_pool,
  p_actor_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  next_reg record;
  pool_merged boolean;
  usage_before jsonb;
  usage_after jsonb;
  v_available_seats integer;
begin
  perform 1 from public.events where id = p_event_id for update;

  usage_before := public.event_capacity_usage(p_event_id);
  pool_merged := (usage_before ->> 'merged')::boolean;
  v_available_seats := case
    when pool_merged then (usage_before -> 'available' ->> 'total')::integer
    else (usage_before -> 'available' ->> p_freed_pool::text)::integer
  end;

  select id, user_id, transition_version, seats, seat_pool into next_reg
  from public.registrations
  where event_id = p_event_id
    and status = 'waitlisted'
    and (pool_merged or seat_pool = p_freed_pool)
  order by waitlisted_at, id
  limit 1
  for update;

  if not found then
    return;
  end if;

  if v_available_seats is not null and next_reg.seats > v_available_seats then
    return;
  end if;

  update public.registrations
  set status = 'offered',
      offered_at = statement_timestamp(),
      offer_expires_at = statement_timestamp() + interval '24 hours',
      transition_version = transition_version + 1,
      updated_at = statement_timestamp()
  where id = next_reg.id;

  if next_reg.user_id is null then
    update public.registrations
    set status = 'pending_organizer_confirmation',
        offer_expires_at = null,
        transition_version = transition_version + 1,
        updated_at = statement_timestamp()
    where id = next_reg.id;

    usage_after := public.event_capacity_usage(p_event_id);
    perform public.emit_registration_event(
      next_reg.id, p_event_id, null, next_reg.transition_version + 2,
      'registration.pending_organizer_confirmation', p_actor_user_id, 'registration.manual_seat_held',
      jsonb_build_object(
        'status', 'waitlisted', 'seats', next_reg.seats,
        'seat_pool', next_reg.seat_pool, 'capacity_usage', usage_before
      ),
      jsonb_build_object(
        'status', 'pending_organizer_confirmation', 'seats', next_reg.seats,
        'seat_pool', next_reg.seat_pool, 'capacity_usage', usage_after
      )
    );
  else
    usage_after := public.event_capacity_usage(p_event_id);
    perform public.emit_registration_event(
      next_reg.id, p_event_id, next_reg.user_id, next_reg.transition_version + 1,
      'registration.offered', p_actor_user_id, 'registration.offered',
      jsonb_build_object(
        'status', 'waitlisted', 'seats', next_reg.seats,
        'seat_pool', next_reg.seat_pool, 'capacity_usage', usage_before
      ),
      jsonb_build_object(
        'status', 'offered', 'seats', next_reg.seats,
        'seat_pool', next_reg.seat_pool, 'capacity_usage', usage_after
      )
    );
  end if;
end;
$$;

create or replace function public.organizer_add_manual_participant(
  p_event_id uuid,
  p_display_name text,
  p_contact text default null,
  p_status public.registration_status default 'confirmed'
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_actor_user_id uuid := auth.uid();
  event_row public.events%rowtype;
  usage_before jsonb;
  usage_after jsonb;
  pool_merged boolean;
  v_available_seats integer;
  new_status public.registration_status;
  new_registration_id uuid;
  new_reg public.registrations%rowtype;
  waitlist_head_id uuid;
  normalized_display_name text := btrim(coalesce(p_display_name, ''));
  normalized_contact text := nullif(btrim(coalesce(p_contact, '')), '');
begin
  select * into event_row from public.events where id = p_event_id for update;
  if not found then
    raise exception 'event not found' using errcode = 'P0002';
  end if;

  if not public.is_organizer_admin(event_row.organizer_id, v_actor_user_id) then
    raise exception 'only an owner or admin may manage the participant roster' using errcode = '42501';
  end if;
  if normalized_display_name = '' then
    raise exception 'display name is required' using errcode = '22023';
  end if;
  if p_status not in ('confirmed', 'waitlisted', 'pending_organizer_confirmation') then
    raise exception 'invalid initial status for a manual participant' using errcode = '22023';
  end if;

  perform public.sweep_event_locked(p_event_id);
  select * into event_row from public.events where id = p_event_id;
  usage_before := public.event_capacity_usage(p_event_id);
  new_status := p_status;

  if p_status in ('confirmed', 'pending_organizer_confirmation') then
    pool_merged := (usage_before ->> 'merged')::boolean;
    v_available_seats := case
      when pool_merged then (usage_before -> 'available' ->> 'total')::integer
      else (usage_before -> 'available' ->> 'public')::integer
    end;
    if v_available_seats is not null and v_available_seats < 1 then
      new_status := 'waitlisted';
    end if;
  end if;

  insert into public.registrations (
    event_id, user_id, status, seats, seat_pool,
    manual_display_name, manual_contact, added_by_user_id,
    display_name_snapshot, waitlisted_at
  ) values (
    p_event_id, null, 'waitlisted', 1, 'public',
    normalized_display_name, normalized_contact, v_actor_user_id,
    normalized_display_name, statement_timestamp()
  )
  returning * into new_reg;
  new_registration_id := new_reg.id;

  if p_status = 'confirmed' then
    perform public.promote_next_waitlisted_locked_core(p_event_id, 'public', v_actor_user_id);
    -- The host asked for this entry to be confirmed: if it was the one
    -- that got the seat, the host's confirmation is already given.
    update public.registrations
    set status = 'confirmed',
        transition_version = transition_version + 1,
        updated_at = statement_timestamp()
    where id = new_registration_id and status = 'pending_organizer_confirmation';
  elsif p_status = 'pending_organizer_confirmation' and new_status <> 'waitlisted' then
    select id into waitlist_head_id
    from public.registrations
    where event_id = p_event_id and status = 'waitlisted'
    order by waitlisted_at, id
    limit 1
    for update;

    if waitlist_head_id = new_registration_id then
      update public.registrations
      set status = 'offered',
          offered_at = statement_timestamp(),
          offer_expires_at = statement_timestamp() + interval '24 hours',
          transition_version = transition_version + 1,
          updated_at = statement_timestamp()
      where id = new_registration_id;

      update public.registrations
      set status = new_status,
          transition_version = transition_version + 1,
          updated_at = statement_timestamp()
      where id = new_registration_id;
    end if;
  end if;

  select * into new_reg
  from public.registrations
  where id = new_registration_id;
  new_status := new_reg.status;
  usage_after := public.event_capacity_usage(p_event_id);

  insert into public.audit_logs (
    actor_user_id, organizer_id, event_id, registration_id, action, before_state, after_state
  ) values (
    v_actor_user_id, event_row.organizer_id, p_event_id, new_registration_id,
    'registration.manual_added',
    jsonb_build_object('capacity_usage', usage_before),
    jsonb_build_object(
      'display_name', new_reg.manual_display_name,
      'requested_status', p_status,
      'status', new_status,
      'capacity_usage', usage_after
    )
  );

  return new_registration_id;
end;
$$;

create or replace function public.organizer_edit_manual_participant(
  p_registration_id uuid,
  p_display_name text default null,
  p_contact text default null,
  p_status public.registration_status default null
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_actor_user_id uuid := auth.uid();
  reg public.registrations%rowtype;
  before_reg public.registrations%rowtype;
  after_reg public.registrations%rowtype;
  event_row public.events%rowtype;
  usage_before jsonb;
  usage_after jsonb;
  target_event_id uuid;
  normalized_display_name text := nullif(btrim(coalesce(p_display_name, '')), '');
  normalized_contact text := nullif(btrim(coalesce(p_contact, '')), '');
begin
  select event_id into target_event_id from public.registrations where id = p_registration_id;
  if not found then
    raise exception 'registration not found' using errcode = 'P0002';
  end if;

  select * into event_row from public.events where id = target_event_id for update;
  select * into reg from public.registrations where id = p_registration_id for update;
  if not found then
    raise exception 'registration not found' using errcode = 'P0002';
  end if;
  if reg.user_id is not null then
    raise exception 'this registration is self-managed, not a manual entry' using errcode = '42501';
  end if;
  if not public.is_organizer_admin(event_row.organizer_id, v_actor_user_id) then
    raise exception 'only an owner or admin may manage the participant roster' using errcode = '42501';
  end if;
  if p_status is not null and p_status not in
    ('confirmed', 'waitlisted', 'pending_organizer_confirmation', 'cancelled', 'removed_by_organizer')
  then
    raise exception 'invalid status for a manual participant' using errcode = '22023';
  end if;

  perform public.sweep_event_locked(reg.event_id);
  select * into reg from public.registrations where id = p_registration_id for update;
  before_reg := reg;
  usage_before := public.event_capacity_usage(reg.event_id);

  if p_status = 'confirmed' and reg.status = 'waitlisted' then
    perform public.promote_next_waitlisted_locked_core(reg.event_id, reg.seat_pool, v_actor_user_id);
    select * into reg from public.registrations where id = p_registration_id for update;
    if reg.status = 'pending_organizer_confirmation' then
      -- It was first in line and got the seat; confirming is what the host asked.
      update public.registrations
      set status = 'confirmed',
          transition_version = transition_version + 1,
          updated_at = statement_timestamp()
      where id = p_registration_id
      returning * into reg;
    end if;
    if reg.status <> 'confirmed' then
      raise exception 'manual waitlisted participant is not eligible for confirmation'
        using errcode = '55000';
    end if;
  elsif p_status is not null then
    update public.registrations
    set status = p_status,
        waitlisted_at = case
          when p_status = 'waitlisted' and status <> 'waitlisted' then statement_timestamp()
          when p_status <> 'waitlisted' then null
          else waitlisted_at
        end,
        transition_version = transition_version + 1,
        updated_at = statement_timestamp()
    where id = p_registration_id;

    if reg.status in ('offered', 'pending_organizer_confirmation', 'confirmed')
      and p_status in ('cancelled', 'removed_by_organizer')
    then
      perform public.promote_next_waitlisted_locked_core(reg.event_id, reg.seat_pool, v_actor_user_id);
    end if;
  end if;

  update public.registrations
  set manual_display_name = coalesce(normalized_display_name, manual_display_name),
      display_name_snapshot = coalesce(normalized_display_name, display_name_snapshot),
      manual_contact = case
        when p_contact is null then manual_contact
        else normalized_contact
      end,
      updated_at = statement_timestamp()
  where id = p_registration_id
  returning * into after_reg;
  usage_after := public.event_capacity_usage(reg.event_id);

  insert into public.audit_logs (
    actor_user_id, organizer_id, event_id, registration_id, action, before_state, after_state
  ) values (
    v_actor_user_id, event_row.organizer_id, reg.event_id, p_registration_id,
    'registration.manual_edited',
    jsonb_build_object(
      'display_name', before_reg.manual_display_name,
      'status', before_reg.status,
      'capacity_usage', usage_before
    ),
    jsonb_build_object(
      'display_name', after_reg.manual_display_name,
      'status', after_reg.status,
      'capacity_usage', usage_after
    )
  );
end;
$$;

create function public.organizer_release_manual_hold(p_registration_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_actor_user_id uuid := auth.uid();
  reg public.registrations%rowtype;
  event_row public.events%rowtype;
  usage_before jsonb;
  usage_after jsonb;
  target_event_id uuid;
begin
  select event_id into target_event_id from public.registrations where id = p_registration_id;
  if not found then
    raise exception 'registration not found' using errcode = 'P0002';
  end if;
  select * into event_row from public.events where id = target_event_id for update;
  select * into reg from public.registrations where id = p_registration_id for update;
  if not found then
    raise exception 'registration not found' using errcode = 'P0002';
  end if;
  if reg.user_id is not null then
    raise exception 'this registration is self-managed, not a manual entry' using errcode = '42501';
  end if;
  if not public.is_organizer_admin(event_row.organizer_id, v_actor_user_id) then
    raise exception 'only an owner or admin may manage the participant roster' using errcode = '42501';
  end if;

  perform public.sweep_event_locked(reg.event_id);
  select * into reg from public.registrations where id = p_registration_id for update;
  if reg.status <> 'pending_organizer_confirmation' then
    raise exception 'this seat is no longer awaiting confirmation' using errcode = '55000';
  end if;
  usage_before := public.event_capacity_usage(reg.event_id);

  update public.registrations
  set status = 'removed_by_organizer',
      transition_version = transition_version + 1,
      updated_at = statement_timestamp()
  where id = p_registration_id;

  perform public.promote_next_waitlisted_locked_core(reg.event_id, reg.seat_pool, v_actor_user_id);
  usage_after := public.event_capacity_usage(reg.event_id);

  insert into public.audit_logs (
    actor_user_id, organizer_id, event_id, registration_id, action, before_state, after_state
  ) values (
    v_actor_user_id, event_row.organizer_id, reg.event_id, p_registration_id,
    'registration.manual_hold_released',
    jsonb_build_object('status', reg.status, 'capacity_usage', usage_before),
    jsonb_build_object('status', 'removed_by_organizer', 'capacity_usage', usage_after)
  );
end;
$$;

revoke all on function public.organizer_release_manual_hold(uuid) from public, anon, authenticated;
grant execute on function public.organizer_release_manual_hold(uuid) to authenticated;
