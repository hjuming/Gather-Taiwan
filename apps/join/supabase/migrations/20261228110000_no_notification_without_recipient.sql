-- emit_registration_event: an entry without an account has nobody to notify.
--
-- Every change to a registration goes through this function, which queues
-- a notification for the registrant and writes the audit row. For an entry
-- the host added by hand the registrant is NULL, the notification insert
-- violated outbox_events.recipient_user_id NOT NULL, and the whole action
-- failed with it. cancel_event() was one such action: a gathering with any
-- manual entry still active could not be cancelled.
--
-- Now a NULL recipient queues nothing and the audit row is written as
-- before. Registrations with an account are notified exactly as before.
-- No caller changes; cancel_event() is untouched and simply stops failing.
-- Replacing a function in place keeps its owner and ACL (internal only).

create or replace function public.emit_registration_event(
  p_registration_id uuid,
  p_event_id uuid,
  p_recipient_user_id uuid,
  p_transition_version bigint,
  p_notification_kind text,
  p_actor_user_id uuid,
  p_action text,
  p_before jsonb,
  p_after jsonb
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
begin
  if p_recipient_user_id is not null then
    insert into public.outbox_events (
      event_id, registration_id, recipient_user_id, transition_version,
      notification_kind
    ) values (
      p_event_id, p_registration_id, p_recipient_user_id, p_transition_version,
      p_notification_kind
    )
    on conflict (registration_id, transition_version, notification_kind) do nothing;
  end if;

  insert into public.audit_logs (
    actor_user_id, event_id, registration_id, action, before_state, after_state
  ) values (
    p_actor_user_id, p_event_id, p_registration_id, p_action, p_before, p_after
  );
end;
$$;
