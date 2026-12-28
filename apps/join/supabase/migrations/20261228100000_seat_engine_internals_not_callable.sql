-- The seat engine's internal steps are not for clients to call.
--
-- sweep_event_locked() and promote_next_waitlisted_locked() were created
-- without a revoke, so they kept the default EXECUTE for everyone. Both are
-- SECURITY DEFINER and take no notice of who is calling: through the API,
-- anyone, signed in or not, could call the promotion directly and have a
-- waitlisted sign-up offered a seat that nobody had freed.
--
-- They are only ever meant to run inside the engine's own functions
-- (register, cancel, accept, decline, organizer actions), which are
-- SECURITY DEFINER too and therefore call them as the owner. Those keep
-- working; direct calls are refused.

revoke all on function public.sweep_event_locked(uuid) from public, anon, authenticated;
revoke all on function public.promote_next_waitlisted_locked(uuid, public.seat_pool) from public, anon, authenticated;
