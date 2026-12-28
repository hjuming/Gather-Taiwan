-- Manual entries: every way of giving up a seat hands it on, and a held
-- seat can be released without risk to a guest confirmed meanwhile.
--
-- 1. organizer_edit_manual_participant() could set a seated or held entry
--    to cancelled / removed_by_organizer (it always could), but unlike
--    organizer_remove_manual_participant() it left the seat with nobody.
--    It now locks the event, sweeps, and when the edit takes an entry out
--    of a seat it calls the seat engine's promotion for that entry's pool.
--    An entry that held no seat frees none, so repeating the edit does not
--    promote a second person. What may be edited, by whom, and the audit
--    row are unchanged.
--
-- 2. organizer_release_manual_hold() is new: it releases a seat that is
--    being held for the host to confirm, and only that. If the entry is no
--    longer awaiting confirmation (confirmed from another page, already
--    released) it refuses with 55000 instead of removing a guest the host
--    did not mean to remove. organizer_remove_manual_participant() is
--    unchanged and still removes an entry whatever its status.
--
-- No existing row is changed by this migration.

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
begin
  select * into reg from public.registrations where id = p_registration_id;
  if not found then
    raise exception 'registration not found' using errcode = 'P0002';
  end if;
  if reg.user_id is not null then
    raise exception 'this registration is self-managed, not a manual entry' using errcode = '42501';
  end if;
  if not public.is_organizer_admin(public.event_organizer_id(reg.event_id), v_actor_user_id) then
    raise exception 'only an owner or admin may manage the participant roster' using errcode = '42501';
  end if;
  if p_status is not null and p_status not in
    ('confirmed', 'waitlisted', 'pending_organizer_confirmation', 'cancelled', 'removed_by_organizer')
  then
    raise exception 'invalid status for a manual participant' using errcode = '22023';
  end if;

  -- Same order as every other seat change: event row first, then sweep,
  -- then look at the row as it is now.
  perform 1 from public.events where id = reg.event_id for update;
  perform public.sweep_event_locked(reg.event_id);
  select * into reg from public.registrations where id = p_registration_id;

  update public.registrations
  set manual_display_name = coalesce(nullif(btrim(p_display_name), ''), manual_display_name),
      display_name_snapshot = coalesce(nullif(btrim(p_display_name), ''), display_name_snapshot),
      manual_contact = case
        when p_contact is null then manual_contact
        else nullif(btrim(p_contact), '')
      end,
      status = coalesce(p_status, status),
      waitlisted_at = case
        when p_status = 'waitlisted' and status <> 'waitlisted' then statement_timestamp()
        when p_status is not null and p_status <> 'waitlisted' then null
        else waitlisted_at
      end,
      transition_version = transition_version + 1,
      updated_at = statement_timestamp()
  where id = p_registration_id;

  insert into public.audit_logs (
    actor_user_id, event_id, registration_id, action, before_state, after_state
  ) values (
    v_actor_user_id, reg.event_id, p_registration_id, 'registration.manual_edited',
    jsonb_build_object('display_name', reg.manual_display_name, 'status', reg.status),
    jsonb_build_object('display_name', coalesce(p_display_name, reg.manual_display_name), 'status', coalesce(p_status, reg.status))
  );

  -- The entry held a seat and no longer does: the seat goes to the next in
  -- line. A row that already held none (the same edit sent twice) frees none.
  if reg.status in ('offered', 'pending_organizer_confirmation', 'confirmed')
    and p_status in ('waitlisted', 'cancelled', 'removed_by_organizer')
  then
    perform public.promote_next_waitlisted_locked(reg.event_id, reg.seat_pool);
  end if;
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
begin
  select * into reg from public.registrations where id = p_registration_id;
  if not found then
    raise exception 'registration not found' using errcode = 'P0002';
  end if;
  if reg.user_id is not null then
    raise exception 'this registration is self-managed, not a manual entry' using errcode = '42501';
  end if;
  if not public.is_organizer_admin(public.event_organizer_id(reg.event_id), v_actor_user_id) then
    raise exception 'only an owner or admin may manage the participant roster' using errcode = '42501';
  end if;

  perform 1 from public.events where id = reg.event_id for update;
  perform public.sweep_event_locked(reg.event_id);
  select * into reg from public.registrations where id = p_registration_id;

  if reg.status <> 'pending_organizer_confirmation' then
    raise exception 'this seat is no longer awaiting confirmation' using errcode = '55000';
  end if;

  update public.registrations
  set status = 'removed_by_organizer', transition_version = transition_version + 1,
      updated_at = statement_timestamp()
  where id = p_registration_id;

  insert into public.audit_logs (
    actor_user_id, event_id, registration_id, action, before_state, after_state
  ) values (
    v_actor_user_id, reg.event_id, p_registration_id, 'registration.manual_hold_released',
    jsonb_build_object('status', reg.status), jsonb_build_object('status', 'removed_by_organizer')
  );

  perform public.promote_next_waitlisted_locked(reg.event_id, reg.seat_pool);
end;
$$;

revoke all on function public.organizer_release_manual_hold(uuid) from public, anon, authenticated;
grant execute on function public.organizer_release_manual_hold(uuid) to authenticated;
