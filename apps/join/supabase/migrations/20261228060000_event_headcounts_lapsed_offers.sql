-- event_headcounts().held: allow for offers that have run out.
--
-- An offered seat is held for 24 hours. Nothing expires it on the clock:
-- the next register_for_event (or cancel, accept, ...) sweeps the event
-- first, turns each run-out offer into offer_expired and hands its seat to
-- the next waitlisted sign-up, if there is one. Until that sweep the row
-- still says "offered", so `held` counted a seat the engine was about to
-- free, and the page offered the waitlist to someone who then got a seat.
--
-- `held` is now what it will be right after that sweep: each run-out offer
-- stops counting unless a waitlisted sign-up is there to take its seat.
-- (Events with a reserved invite pool promote per pool; the page does not
-- predict for those at all, see src/lib/event-state.ts.)
--
-- The function still only reads. Who may see a row, the 100-id limit,
-- `going`, `waitlisted` and the return type are as in 20261228040000.

create or replace function public.event_headcounts(p_event_ids uuid[])
returns table (event_id uuid, going integer, waitlisted integer, held integer)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    counted.id,
    counted.going,
    counted.waitlisted,
    counted.held - greatest(0, counted.lapsed - counted.waitlisted)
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
      ), 0)::integer as lapsed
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
