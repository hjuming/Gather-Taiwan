-- event_public_summary(slug): what the gathering page shows under its
-- title to anyone with the link: who started it and how many are coming.
--
-- The Worker's /app/api/event-summary read events, organizers,
-- registrations and event_invitation_targets with the service-role key.
-- No migration grants service_role those tables, and the key was sent as a
-- Bearer token, which the new secret keys do not accept, so the endpoint
-- answered 502 for every slug. This function gives exactly the four values
-- the endpoint returns and nothing else, so the Worker can call it with
-- the publishable key and needs no secret for it.
--
-- Rules, the same as the endpoint had:
--   * only a published gathering that is public or unlisted; anything
--     else, or an unknown slug, gives null
--   * the count is attendance (confirmed seats plus invitees coming), and
--     only when the host shows it; otherwise it is null
--
-- Forward-only; adds one function. No data is changed.

create function public.event_public_summary(p_slug text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  select jsonb_build_object(
    'organizer_display_name', nullif(btrim(organizer.display_name), ''),
    'capacity', event.capacity,
    'show_capacity', event.roster_show_capacity,
    'going', case when event.roster_show_capacity then public.event_attendance_count(event.id) end
  )
  from public.events event
  join public.organizers organizer on organizer.id = event.organizer_id
  where event.slug = p_slug
    and event.status = 'published'
    and event.visibility in ('public', 'unlisted')
$$;

revoke all on function public.event_public_summary(text) from public, anon, authenticated;
grant execute on function public.event_public_summary(text) to anon, authenticated;
