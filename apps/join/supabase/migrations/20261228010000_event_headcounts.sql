-- Attendance counts for gathering pages and lists.
--
-- registrations is readable only by its owner and the event's hosts, so
-- nobody else could see how many people are coming. This function returns
-- seat totals only, never rows or names, and only where the count is
-- meant to be visible:
--   * to the event's organizer members, always;
--   * to anyone who can view the event, when the host has turned on
--     events.roster_show_capacity (change order: "roster_show_capacity
--     才能顯示「已接受／總席次」").
-- Events that fail both checks are simply absent from the result.

create function public.event_headcounts(p_event_ids uuid[])
returns table (event_id uuid, going integer, waitlisted integer)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    e.id,
    coalesce(sum(r.seats) filter (where r.status = 'confirmed'), 0)::integer,
    coalesce(sum(r.seats) filter (where r.status = 'waitlisted'), 0)::integer
  from public.events e
  left join public.registrations r
    on r.event_id = e.id
    and r.status in ('confirmed', 'waitlisted')
  where cardinality(p_event_ids) <= 100
    and e.id = any (p_event_ids)
    and (
      public.is_organizer_member(e.organizer_id)
      or (e.roster_show_capacity and public.can_view_event(e.id))
    )
  group by e.id
$$;

revoke all on function public.event_headcounts(uuid[]) from public, anon, authenticated;
grant execute on function public.event_headcounts(uuid[]) to anon, authenticated;
