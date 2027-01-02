-- event_headcounts(): count run-out offers the way sweep_event_locked()
-- will settle them, pool by pool.
--
-- The first version (20261228040000) let any waiting entry stand in for a
-- run-out offer. While the invited and public pools are still separate, a
-- run-out public offer is not taken over by someone waiting in the invite
-- pool: the seat simply becomes free. The totals therefore changed when
-- the sweep ran. This version follows the sweep:
--
--   * a run-out offer holds no seat;
--   * each run-out offer lets one waiting entry of the same pool move up,
--     as far as that pool (and the whole gathering) has room;
--   * once the pools are merged (no reserve, the reserve released, or its
--     deadline passed, which the sweep turns into a release) the waiting
--     list fills whatever room the gathering has.
--
-- `held` counts the entries that move up, `waitlisted` no longer does, so
-- both read the same before and after the sweep. `going` is unchanged:
-- confirmed seats plus invitees who answered that they are coming.
-- Entries are counted by their seats; an entry asking for more seats than
-- are free is treated as one that fits, which the sweep would leave
-- waiting (sign-up creates single-seat entries only).
--
-- Forward-only: replaces the function body, changes no data.

create or replace function public.event_headcounts(p_event_ids uuid[])
returns table (event_id uuid, going integer, waitlisted integer, held integer)
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  with counted as (
    select
      e.id,
      e.capacity,
      e.invite_reserved_seats as reserved,
      e.capacity is null or e.invite_reserved_seats is null as never_split,
      e.invite_pool_released_at is not null
        or (e.invite_pool_deadline is not null and e.invite_pool_deadline < statement_timestamp()) as released,
      coalesce(sum(r.seats) filter (where r.status = 'confirmed'), 0)::integer as confirmed,
      coalesce(sum(r.seats) filter (where r.live and r.seat_pool = 'public'), 0)::integer as live_public,
      coalesce(sum(r.seats) filter (where r.live and r.seat_pool = 'invite'), 0)::integer as live_invite,
      coalesce(sum(r.seats) filter (where r.lapsed and r.seat_pool = 'public'), 0)::integer as lapsed_public,
      coalesce(sum(r.seats) filter (where r.lapsed and r.seat_pool = 'invite'), 0)::integer as lapsed_invite,
      coalesce(sum(r.seats) filter (where r.status = 'waitlisted' and r.seat_pool = 'public'), 0)::integer as waiting_public,
      coalesce(sum(r.seats) filter (where r.status = 'waitlisted' and r.seat_pool = 'invite'), 0)::integer as waiting_invite,
      (
        select count(*)::integer
        from public.event_invitation_targets t
        where t.event_id = e.id and t.response = 'attending' and t.revoked_at is null
      ) as invitees
    from public.events e
    left join lateral (
      select
        registration.status,
        registration.seats,
        registration.seat_pool,
        registration.status = 'offered' and registration.offer_expires_at < statement_timestamp() as lapsed,
        registration.status in ('pending_organizer_confirmation', 'confirmed')
          or (registration.status = 'offered'
              and not coalesce(registration.offer_expires_at < statement_timestamp(), false)) as live
      from public.registrations registration
      where registration.event_id = e.id
        and registration.status in ('offered', 'pending_organizer_confirmation', 'confirmed', 'waitlisted')
    ) r on true
    where cardinality(p_event_ids) <= 100
      and e.id = any (p_event_ids)
      and (
        public.is_organizer_member(e.organizer_id)
        or (e.roster_show_capacity and public.can_view_event(e.id))
      )
    group by e.id
  ), settled as (
    select
      counted.*,
      counted.live_public + counted.live_invite + counted.invitees as occupied,
      case
        -- No limit: every run-out offer passes to someone waiting.
        when counted.capacity is null then least(
          counted.lapsed_public + counted.lapsed_invite,
          counted.waiting_public + counted.waiting_invite
        )
        -- Released: the waiting list fills the room there is.
        when counted.released and counted.reserved is not null then least(
          counted.waiting_public + counted.waiting_invite,
          greatest(0, counted.capacity - counted.live_public - counted.live_invite - counted.invitees)
        )
        -- One pool from the start: one move per run-out offer, within room.
        when counted.never_split then least(
          counted.lapsed_public + counted.lapsed_invite,
          counted.waiting_public + counted.waiting_invite,
          greatest(0, counted.capacity - counted.live_public - counted.live_invite - counted.invitees)
        )
        else null
      end as moved_merged,
      least(
        counted.lapsed_public,
        counted.waiting_public,
        greatest(0, least(
          counted.capacity - counted.live_public - counted.live_invite - counted.invitees,
          counted.capacity - counted.reserved - counted.live_public
        ))
      ) as moved_public
    from counted
  ), moved as (
    select
      settled.*,
      coalesce(
        settled.moved_merged,
        settled.moved_public + least(
          settled.lapsed_invite,
          settled.waiting_invite,
          greatest(0, least(
            settled.capacity - settled.occupied - settled.moved_public,
            settled.reserved - settled.live_invite - settled.invitees
          ))
        )
      ) as moved_up
    from settled
  )
  select
    moved.id,
    moved.confirmed + moved.invitees,
    moved.waiting_public + moved.waiting_invite - moved.moved_up,
    moved.occupied + moved.moved_up
  from moved
$$;

revoke all on function public.event_headcounts(uuid[]) from public, anon, authenticated;
grant execute on function public.event_headcounts(uuid[]) to anon, authenticated;
