-- organizer_remove_manual_participant: hand the freed seat to the waitlist.
--
-- Removing a manually added participant who held a seat set the row to
-- removed_by_organizer and stopped there. Nobody on the waitlist was
-- offered the seat, so the next new sign-up took it ahead of everyone
-- already waiting.
--
-- The removal now does what cancel_registration does when a seat comes
-- free, using the seat engine's own functions:
--   * lock the event row and sweep run-out offers first;
--   * when the removed row held a seat (offered, awaiting the host or
--     confirmed), call promote_next_waitlisted_locked() for that row's
--     seat pool: the longest-waiting sign-up of the same pool is offered
--     the seat (any pool once the invite pool has been released).
-- Removing a waitlisted row frees no seat and promotes nobody.
--
-- One case is left as it was: when the next in line is itself a manually
-- added entry. The engine cannot offer a seat to an entry without an
-- account (the offer's notification needs a recipient, and the call
-- fails), so nothing is promoted and the host, who is looking at the
-- roster, decides. Nobody behind that entry is moved ahead of it.
--
-- Who may call it, what it refuses, the status it sets and the audit row
-- are unchanged. Replacing a function in place keeps its owner and ACL.

create or replace function public.organizer_remove_manual_participant(p_registration_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_actor_user_id uuid := auth.uid();
  reg public.registrations%rowtype;
  next_has_account boolean;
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
    -- Who promote_next_waitlisted_locked() would pick, by its own rule.
    select r.user_id is not null into next_has_account
    from public.registrations r
    where r.event_id = reg.event_id
      and r.status = 'waitlisted'
      and (
        r.seat_pool = reg.seat_pool
        or exists (select 1 from public.events e where e.id = reg.event_id and e.invite_pool_released_at is not null)
      )
    order by r.waitlisted_at, r.id
    limit 1;

    if next_has_account then
      perform public.promote_next_waitlisted_locked(reg.event_id, reg.seat_pool);
    end if;
  end if;
end;
$$;
