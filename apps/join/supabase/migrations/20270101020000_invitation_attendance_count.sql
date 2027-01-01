-- The invitation page's "attending_count" is attendance, not occupancy.
--
-- respond_to_event_invitation() and get_event_invitation_by_slug()
-- (20260815060000) reported every occupied seat as attending_count, so a
-- seat held for the host to confirm, or an offer not yet answered, showed
-- as someone coming, and the invitation page disagreed with every other
-- count. Attendance is the same everywhere: confirmed seats, plus
-- invitees who answered that they are coming (as event_headcounts().going).
-- A held seat still takes up room: the capacity checks in these functions
-- keep using event_capacity_usage() and are not changed.
--
-- Forward-only: adds one helper and republishes the two functions with
-- only the attending_count line changed. No data is changed.

create function public.event_attendance_count(p_event_id uuid)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  select (
    coalesce((
      select sum(registration.seats)
      from public.registrations registration
      where registration.event_id = p_event_id and registration.status = 'confirmed'
    ), 0)
    + (
      select count(*)
      from public.event_invitation_targets target
      where target.event_id = p_event_id and target.response = 'attending' and target.revoked_at is null
    )
  )::integer
$$;
-- Called only from inside the functions below.
revoke all on function public.event_attendance_count(uuid) from public, anon, authenticated;

create or replace function public.respond_to_event_invitation(
  p_slug text,
  p_invitee_token text,
  p_response text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_event public.events%rowtype;
  v_token_hash text;
  v_response text := lower(btrim(coalesce(p_response, '')));
  v_previous_response text;
  v_target public.event_invitation_targets%rowtype;
  usage_before jsonb;
  usage_after jsonb;
begin
  if p_slug is null or p_slug !~ '^[a-z0-9][a-z0-9-]{2,95}$' then
    raise exception 'invalid event link' using errcode = '22023';
  end if;
  if p_invitee_token is null or length(btrim(p_invitee_token)) < 16 then
    raise exception 'invalid or revoked invitation token' using errcode = '42501';
  end if;
  if v_response not in ('pending', 'attending', 'declined') then
    raise exception 'response must be pending, attending, or declined' using errcode = '22023';
  end if;

  select * into v_event
  from public.events
  where slug = p_slug
    and status = 'published'
    and visibility = 'private'
    and invite_only
  for update;
  if not found then
    raise exception 'invitation event not found' using errcode = 'P0002';
  end if;

  perform public.sweep_event_locked(v_event.id);
  select * into v_event from public.events where id = v_event.id;

  v_token_hash := public.hash_invitee_key(p_invitee_token);
  select * into v_target
  from public.event_invitation_targets
  where event_id = v_event.id
    and guest_key_hash = v_token_hash
    and revoked_at is null
  for update;
  if not found then
    raise exception 'invalid or revoked invitation token' using errcode = '42501';
  end if;

  v_previous_response := v_target.response;
  usage_before := public.event_capacity_usage(v_event.id);

  update public.event_invitation_targets
  set response = v_response,
      responded_at = case when v_response = 'pending' then null else statement_timestamp() end,
      updated_at = statement_timestamp()
  where id = v_target.id
  returning * into v_target;

  usage_after := public.event_capacity_usage(v_event.id);
  if v_response = 'attending'
    and v_previous_response <> 'attending'
    and (
      (usage_after -> 'within_limits' ->> 'total')::boolean is not true
      or (
        (usage_after ->> 'merged')::boolean is not true
        and (usage_after -> 'within_limits' ->> 'invite')::boolean is not true
      )
    )
  then
    raise exception '這場聚會已額滿' using errcode = '53300';
  end if;

  insert into public.audit_logs (event_id, action, before_state, after_state)
  values (
    v_event.id,
    'event_invitation.response_submitted',
    jsonb_build_object(
      'target_id', v_target.id,
      'response', v_previous_response,
      'capacity_usage', usage_before
    ),
    jsonb_build_object(
      'target_id', v_target.id,
      'response', v_target.response,
      'capacity_usage', usage_after
    )
  );

  return jsonb_build_object(
    'id', v_target.id,
    'display_name', v_target.display_name,
    'response', v_target.response,
    'attending_count', public.event_attendance_count(v_event.id),
    'capacity', v_event.capacity
  );
end;
$$;

create or replace function public.get_event_invitation_by_slug(
  p_slug text,
  p_guest_key text default null
)
returns jsonb
language plpgsql
security definer
stable
set search_path = pg_catalog, public, extensions
as $$
declare
  v_event public.events%rowtype;
  v_organizer_name text;
  v_guest_key_hash text;
  v_current_target public.event_invitation_targets%rowtype;
  v_capacity_usage jsonb;
  v_invitees jsonb;
begin
  if p_slug is null or p_slug !~ '^[a-z0-9][a-z0-9-]{2,95}$' then
    return null;
  end if;

  select * into v_event
  from public.events
  where slug = p_slug
    and status = 'published'
    and visibility = 'private'
    and invite_only
  limit 1;
  if not found then
    return null;
  end if;

  select display_name into v_organizer_name
  from public.organizers
  where id = v_event.organizer_id;

  if nullif(btrim(coalesce(p_guest_key, '')), '') is not null then
    v_guest_key_hash := public.hash_invitee_key(p_guest_key);
    select * into v_current_target
    from public.event_invitation_targets
    where event_id = v_event.id
      and guest_key_hash = v_guest_key_hash
      and revoked_at is null;
  end if;

  v_capacity_usage := public.event_capacity_usage(v_event.id);

  -- Roster projection remains name-deduplicated against every active target.
  -- This display-only rule must not influence the capacity envelope above.
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', roster.roster_id,
        'display_name', roster.display_name,
        'response', roster.response
      ) order by roster.created_at, roster.source_order, roster.display_name
    ),
    '[]'::jsonb
  ) into v_invitees
  from (
    select target.id as roster_id, target.display_name, target.response, target.created_at, 0 as source_order
    from public.event_invitation_targets target
    where target.event_id = v_event.id and target.revoked_at is null
    union all
    select
      registration.id as roster_id,
      coalesce(
        nullif(btrim(registration.manual_display_name), ''),
        nullif(btrim(registration.display_name_snapshot), ''),
        '未命名參加者'
      ) as display_name,
      case when registration.status = 'confirmed' then 'attending' else 'pending' end as response,
      registration.created_at,
      1 as source_order
    from public.registrations registration
    where registration.event_id = v_event.id
      and registration.status in ('offered', 'pending_organizer_confirmation', 'confirmed', 'waitlisted')
      and not exists (
        select 1 from public.event_invitation_targets target
        where target.event_id = v_event.id
          and target.revoked_at is null
          and lower(btrim(target.display_name)) = lower(btrim(coalesce(
            registration.manual_display_name,
            registration.display_name_snapshot,
            '未命名參加者'
          )))
      )
  ) roster;

  return jsonb_build_object(
    'id', v_event.id,
    'organizer_id', v_event.organizer_id,
    'created_by_user_id', v_event.created_by_user_id,
    'slug', v_event.slug,
    'title', v_event.title,
    'summary', v_event.summary,
    'description', v_event.description,
    'status', v_event.status,
    'visibility', v_event.visibility,
    'confirmation_mode', v_event.confirmation_mode,
    'timezone', v_event.timezone,
    'starts_at', v_event.starts_at,
    'ends_at', v_event.ends_at,
    'registration_opens_at', v_event.registration_opens_at,
    'registration_closes_at', v_event.registration_closes_at,
    'location_name', v_event.location_name,
    'location_address', v_event.location_address,
    'capacity', v_event.capacity,
    'fee_amount', v_event.fee_amount,
    'fee_mode', v_event.fee_mode,
    'fee_currency', v_event.fee_currency,
    'payment_instructions', v_event.payment_instructions,
    'roster_visibility', v_event.roster_visibility,
    'roster_show_capacity', v_event.roster_show_capacity,
    'invite_only', v_event.invite_only,
    'min_age', v_event.min_age,
    'invite_reserved_seats', v_event.invite_reserved_seats,
    'invite_pool_deadline', v_event.invite_pool_deadline,
    'invite_pool_released_at', v_event.invite_pool_released_at,
    'gathering_type', v_event.gathering_type,
    'cover_image_url', v_event.cover_image_url,
    'updated_at', v_event.updated_at,
    'organizer_display_name', v_organizer_name,
    'attending_count', public.event_attendance_count(v_event.id),
    'invitees', v_invitees,
    'guest_invitee_id', case when v_current_target.id is null then null else v_current_target.id end,
    'guest_response', case when v_current_target.id is null then null else v_current_target.response end,
    'guest_display_name', case when v_current_target.id is null then null else v_current_target.display_name end
  );
end;
$$;
