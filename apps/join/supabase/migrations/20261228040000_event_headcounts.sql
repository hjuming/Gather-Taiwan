-- event_headcounts(): how many people are coming, for anyone allowed to know.
--
-- The roster itself is host-only. This returns totals and nothing else, for
-- up to 100 gatherings at a time, so a list of gatherings can show its
-- numbers in one request without a service key:
--   going      seats confirmed, plus invitees who answered "attending"
--   waitlisted seats waiting
--   held       seats that count against capacity right now: going, plus
--              seats offered or awaiting the host. An offer whose time has
--              run out no longer counts unless nobody is waiting for it,
--              which is what the next sweep will make of it.
-- A gathering is included only for its organizer's members, or when its
-- host shows the numbers (roster_show_capacity) and the caller may view it.
-- Occupancy follows event_capacity_usage(): the same statuses, the same
-- attending invitees.

create function public.event_headcounts(p_event_ids uuid[])
returns table (event_id uuid, going integer, waitlisted integer, held integer)
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  select
    counted.id,
    counted.going + counted.invitees,
    counted.waitlisted,
    counted.held + counted.invitees - greatest(0, counted.lapsed - counted.waitlisted)
  from (
    select
      e.id,
      coalesce(sum(r.seats) filter (where r.status = 'confirmed'), 0)::integer as going,
      coalesce(sum(r.seats) filter (where r.status = 'waitlisted'), 0)::integer as waitlisted,
      coalesce(sum(r.seats) filter (
        where r.status in ('offered', 'pending_organizer_confirmation', 'confirmed')
      ), 0)::integer as held,
      coalesce(sum(r.seats) filter (
        where r.status = 'offered' and r.offer_expires_at < statement_timestamp()
      ), 0)::integer as lapsed,
      (
        select count(*)::integer
        from public.event_invitation_targets t
        where t.event_id = e.id and t.response = 'attending' and t.revoked_at is null
      ) as invitees
    from public.events e
    left join public.registrations r
      on r.event_id = e.id
      and r.status in ('offered', 'pending_organizer_confirmation', 'confirmed', 'waitlisted')
    where cardinality(p_event_ids) <= 100
      and e.id = any (p_event_ids)
      and (
        public.is_organizer_member(e.organizer_id)
        or (e.roster_show_capacity and public.can_view_event(e.id))
      )
    group by e.id
  ) counted
$$;

revoke all on function public.event_headcounts(uuid[]) from public, anon, authenticated;
grant execute on function public.event_headcounts(uuid[]) to anon, authenticated;
