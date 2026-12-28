-- event_headcounts(): also report seats that are held but not yet confirmed.
--
-- register_for_event decides "confirmed or waitlisted" from the seats in
-- status offered, pending_organizer_confirmation or confirmed. The page
-- only knew the confirmed total, so it could offer "join" for a seat the
-- engine would turn into a waitlist place. `held` is that same total, so
-- the page and the engine agree.
--
-- Who may see a row is unchanged from 20261228010000_event_headcounts:
-- organizer members always, anyone who can view the event when
-- roster_show_capacity is on, at most 100 ids per call. `going` and
-- `waitlisted` keep their meaning. The return type changes, which
-- "create or replace" cannot do, hence drop and create.

drop function public.event_headcounts(uuid[]);

create function public.event_headcounts(p_event_ids uuid[])
returns table (event_id uuid, going integer, waitlisted integer, held integer)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    e.id,
    coalesce(sum(r.seats) filter (where r.status = 'confirmed'), 0)::integer,
    coalesce(sum(r.seats) filter (where r.status = 'waitlisted'), 0)::integer,
    coalesce(sum(r.seats) filter (
      where r.status in ('offered', 'pending_organizer_confirmation', 'confirmed')
    ), 0)::integer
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
$$;

revoke all on function public.event_headcounts(uuid[]) from public, anon, authenticated;
grant execute on function public.event_headcounts(uuid[]) to anon, authenticated;
