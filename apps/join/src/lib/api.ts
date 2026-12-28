import { supabase } from "./supabase";
import { createSlug } from "./slug";
import type { EventFieldRow, EventRow, Headcount, RegistrationRow } from "./types";

// events.password_hash is never granted to any role, and Postgres refuses a
// whole `select *` when one column is unreadable, so list columns explicitly.
const EVENT_COLUMNS =
  "id, organizer_id, slug, title, description, status, visibility, starts_at, ends_at, " +
  "registration_opens_at, registration_closes_at, location_name, location_address, " +
  "capacity, fee_amount, payment_instructions";

/** Reads the stored session; unlike auth.getUser() this makes no request. */
async function currentUser() {
  const { data } = await supabase.auth.getSession();
  return data.session?.user ?? null;
}

async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}

export async function ensureUserProfile(displayName: string): Promise<void> {
  const user = await currentUser();
  if (!user) throw new Error("not signed in");

  const { data: existing } = await supabase.from("users").select("id").eq("id", user.id).maybeSingle();
  if (existing) return;

  const { error } = await supabase.from("users").insert({
    id: user.id,
    email: user.email ?? null,
    display_name: displayName,
  });
  if (error) throw error;
}

export async function getEventBySlug(slug: string): Promise<EventRow | null> {
  const { data, error } = await supabase.from("events").select(EVENT_COLUMNS).eq("slug", slug).maybeSingle();
  if (error) throw error;
  return data as unknown as EventRow | null;
}

export async function getEventFields(eventId: string): Promise<EventFieldRow[]> {
  const { data, error } = await supabase
    .from("event_fields")
    .select("*")
    .eq("event_id", eventId)
    .order("position", { ascending: true });
  if (error) throw error;
  return data as EventFieldRow[];
}

/**
 * Every registration of one event the caller may read: the whole roster for
 * its hosts, at most the caller's own rows for everyone else.
 */
export async function getRegistrations(eventId: string): Promise<RegistrationRow[]> {
  if (!(await currentUser())) return [];
  const { data, error } = await supabase
    .from("registrations")
    .select("*")
    .eq("event_id", eventId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data as RegistrationRow[];
}

export async function isEventHost(organizerId: string): Promise<boolean> {
  if (!(await currentUser())) return false;
  return Boolean(await call("is_organizer_admin", { p_organizer_id: organizerId }));
}

/**
 * Seat counts per event. Events whose count the caller may not see are
 * absent from the result. A failed lookup also yields no counts, so pages
 * still work against a database that predates event_headcounts().
 */
export async function getHeadcounts(eventIds: string[]): Promise<Map<string, Headcount>> {
  const counts = new Map<string, Headcount>();
  if (eventIds.length === 0) return counts;
  const { data, error } = await supabase.rpc("event_headcounts", { p_event_ids: eventIds });
  if (error) return counts;
  for (const row of data as ({ event_id: string } & Headcount)[]) {
    counts.set(row.event_id, { going: row.going, waitlisted: row.waitlisted });
  }
  return counts;
}

export interface MyGatherings {
  hosted: EventRow[];
  attending: (RegistrationRow & { events: EventRow })[];
  counts: Map<string, Headcount>;
}

export async function getMyGatherings(): Promise<MyGatherings> {
  const user = await currentUser();
  if (!user) return { hosted: [], attending: [], counts: new Map() };

  const [hosted, attending] = await Promise.all([
    getMyOrganizerIds(user.id).then(async (organizerIds) => {
      if (organizerIds.length === 0) return [];
      const { data, error } = await supabase
        .from("events")
        .select(EVENT_COLUMNS)
        .in("organizer_id", organizerIds)
        .order("starts_at", { ascending: true });
      if (error) throw error;
      return data as unknown as EventRow[];
    }),
    supabase
      .from("registrations")
      .select(`*, events(${EVENT_COLUMNS})`)
      .eq("user_id", user.id)
      .in("status", ["offered", "pending_organizer_confirmation", "confirmed", "waitlisted"])
      .then(({ data, error }) => {
        if (error) throw error;
        return data as unknown as MyGatherings["attending"];
      }),
  ]);

  const hostedIds = new Set(hosted.map((event) => event.id));
  const guestOnly = attending
    .filter((row) => !hostedIds.has(row.event_id))
    .sort((a, b) => a.events.starts_at.localeCompare(b.events.starts_at));
  const counts = await getHeadcounts([...hostedIds, ...guestOnly.map((row) => row.event_id)]);
  return { hosted, attending: guestOnly, counts };
}

async function getMyOrganizerIds(userId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from("organizer_members")
    .select("organizer_id")
    .eq("user_id", userId)
    .is("revoked_at", null);
  if (error) throw error;
  return (data as { organizer_id: string }[]).map((row) => row.organizer_id);
}

/** The caller's host identity, created from their display name on first use. */
async function ensureOrganizerId(): Promise<string> {
  const user = await currentUser();
  if (!user) throw new Error("not signed in");
  const [existing] = await getMyOrganizerIds(user.id);
  if (existing) return existing;

  const { data: profile } = await supabase.from("users").select("display_name").eq("id", user.id).maybeSingle();
  const name = (profile as { display_name?: string } | null)?.display_name?.trim() || "主辦人";
  return (await call("create_organizer", { p_slug: createSlug(name, "host", 63), p_display_name: name })) as string;
}

export interface NewEvent {
  title: string;
  description: string;
  startsAt: string;
  endsAt: string;
  locationName: string;
  locationAddress: string;
  capacity: number | null;
  feeAmount: number;
  paymentInstructions: string;
  listed: boolean;
}

export async function createEvent(input: NewEvent, slug: string): Promise<string> {
  const user = await currentUser();
  if (!user) throw new Error("not signed in");
  const organizerId = await ensureOrganizerId();

  const { error } = await supabase.from("events").insert({
    organizer_id: organizerId,
    created_by_user_id: user.id,
    slug,
    title: input.title,
    description: input.description || null,
    status: "published",
    visibility: input.listed ? "public" : "unlisted",
    timezone: "Asia/Taipei",
    starts_at: input.startsAt,
    ends_at: input.endsAt,
    location_name: input.locationName,
    location_address: input.locationAddress || null,
    capacity: input.capacity,
    fee_amount: input.feeAmount,
    payment_instructions: input.paymentInstructions || null,
    roster_show_capacity: true,
  });
  if (error) throw error;
  return slug;
}

export async function registerForEvent(eventId: string, answers: Record<string, unknown>): Promise<void> {
  await call("register_for_event", {
    p_event_id: eventId,
    p_idempotency_key: crypto.randomUUID(),
    p_answers: answers,
  });
}

export async function cancelRegistration(registrationId: string): Promise<void> {
  await call("cancel_registration", {
    p_registration_id: registrationId,
    p_idempotency_key: crypto.randomUUID(),
  });
}

export const acceptOffer = (id: string) => call("accept_offer", { p_registration_id: id });
export const declineOffer = (id: string) => call("decline_offer", { p_registration_id: id });
export const declarePayment = (id: string) => call("declare_payment_for_registration", { p_registration_id: id });
export const cancelEvent = (eventId: string) => call("cancel_event", { p_event_id: eventId });
export const reportPaymentInstructions = (eventId: string) =>
  call("report_event_payment_instructions", { p_event_id: eventId, p_note: null });

export const hostConfirm = (id: string) => call("organizer_confirm_registration", { p_registration_id: id });
export const hostDecline = (id: string) => call("organizer_decline_registration", { p_registration_id: id });
export const hostAddGuest = (eventId: string, name: string, contact: string) =>
  call("organizer_add_manual_participant", {
    p_event_id: eventId,
    p_display_name: name,
    p_contact: contact || null,
    p_status: "confirmed",
  });

/** Self-registered and host-added rows are removed through different RPCs. */
export function hostRemove(row: RegistrationRow): Promise<unknown> {
  return row.user_id === null
    ? call("organizer_remove_manual_participant", { p_registration_id: row.id })
    : call("organizer_remove_registration", { p_registration_id: row.id });
}
