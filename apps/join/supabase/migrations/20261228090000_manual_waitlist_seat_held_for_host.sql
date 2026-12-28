-- When the next in line was added by the host and has no account, hold the
-- seat for the host to confirm.
--
-- promote_next_waitlisted_locked() offered the freed seat to whoever waited
-- longest and notified them. For an entry the host added by hand there is
-- nobody to notify: the notification insert failed on its missing
-- recipient, and so did whatever had freed the seat (a guest could not
-- cancel while such an entry was first in line).
--
-- Now, for such an entry, the seat is held as pending_organizer_confirmation:
--   * it counts against capacity, so nobody behind it can take the seat;
--   * it does not count as attending until the host confirms it
--     (organizer_edit_manual_participant ... 'confirmed');
--   * the host may instead release it (organizer_remove_manual_participant),
--     which offers the seat to the next in line.
-- The status goes waitlisted -> offered -> pending_organizer_confirmation,
-- the two steps the registration state machine allows; there is no offer
-- deadline, since the host, not a clock, decides. An audit row records it.
-- Sign-ups with an account are promoted exactly as before.
--
-- organizer_remove_manual_participant (20261228080000) no longer needs its
-- own look at who is next: it calls the promotion in every case.
--
-- No existing row is changed by this migration. Replacing functions in
-- place keeps their owner and ACL.

create or replace function public.promote_next_waitlisted_locked(
  p_event_id uuid,
  p_freed_pool public.seat_pool
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  next_reg record;
  pool_merged boolean;
begin
  select invite_pool_released_at is not null into pool_merged
  from public.events where id = p_event_id;

  select id, user_id, transition_version into next_reg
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

  if next_reg.user_id is null then
    update public.registrations
    set status = 'offered', offered_at = statement_timestamp(),
        offer_expires_at = statement_timestamp() + interval '24 hours',
        transition_version = transition_version + 1, updated_at = statement_timestamp()
    where id = next_reg.id;

    update public.registrations
    set status = 'pending_organizer_confirmation', offer_expires_at = null,
        transition_version = transition_version + 1, updated_at = statement_timestamp()
    where id = next_reg.id;

    insert into public.audit_logs (
      actor_user_id, event_id, registration_id, action, before_state, after_state
    ) values (
      auth.uid(), p_event_id, next_reg.id, 'registration.manual_seat_held',
      jsonb_build_object('status', 'waitlisted'),
      jsonb_build_object('status', 'pending_organizer_confirmation')
    );
    return;
  end if;

  update public.registrations
  set status = 'offered', offered_at = statement_timestamp(),
      offer_expires_at = statement_timestamp() + interval '24 hours',
      transition_version = transition_version + 1, updated_at = statement_timestamp()
  where id = next_reg.id;

  perform public.emit_registration_event(
    next_reg.id, p_event_id, next_reg.user_id, next_reg.transition_version + 1,
    'registration.offered', null, 'registration.offered',
    jsonb_build_object('status', 'waitlisted'),
    jsonb_build_object('status', 'offered')
  );
end;
$$;

create or replace function public.organizer_remove_manual_participant(p_registration_id uuid)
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

  -- Same order as every other seat change: event row first, then sweep.
  perform 1 from public.events where id = reg.event_id for update;
  perform public.sweep_event_locked(reg.event_id);
  select * into reg from public.registrations where id = p_registration_id;

  update public.registrations
  set status = 'removed_by_organizer', transition_version = transition_version + 1,
      updated_at = statement_timestamp()
  where id = p_registration_id;

  insert into public.audit_logs (
    actor_user_id, event_id, registration_id, action, before_state, after_state
  ) values (
    v_actor_user_id, reg.event_id, p_registration_id, 'registration.manual_removed',
    jsonb_build_object('status', reg.status), jsonb_build_object('status', 'removed_by_organizer')
  );

  if reg.status in ('offered', 'pending_organizer_confirmation', 'confirmed') then
    perform public.promote_next_waitlisted_locked(reg.event_id, reg.seat_pool);
  end if;
end;
$$;
