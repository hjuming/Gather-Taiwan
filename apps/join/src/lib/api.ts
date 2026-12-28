import { supabase } from "./supabase";
import { createSlug } from "./slug";
import type { EventFieldRow, EventRow, Headcount, RegistrationRow } from "./types";

// events.password_hash is never granted to any role, and Postgres refuses a
// whole `select *` when one column is unreadable, so list columns explicitly.
const EVENT_COLUMNS =
  "id, organizer_id, slug, title, description, status, visibility, starts_at, ends_at, " +
  "registration_opens_at, registration_closes_at, location_name, location_address, " +
  "capacity, fee_amount, payment_instructions, confirmation_mode, invite_only, min_age, " +
  "invite_reserved_seats, invite_pool_released_at";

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

/** event_headcounts() refuses more than this many ids in one call. */
const HEADCOUNT_BATCH = 100;

/**
 * Seat counts per event, asked for in batches. An event is absent from the
 * result when the caller may not see its count or when its batch failed,
 * so "no entry" always means "unknown", never "nobody".
 */
export async function getHeadcounts(eventIds: string[]): Promise<Map<string, Headcount>> {
  const counts = new Map<string, Headcount>();
  const unique = [...new Set(eventIds)];
  const batches: string[][] = [];
  for (let start = 0; start < unique.length; start += HEADCOUNT_BATCH) {
    batches.push(unique.slice(start, start + HEADCOUNT_BATCH));
  }

  await Promise.all(
    batches.map(async (batch) => {
      const { data, error } = await supabase.rpc("event_headcounts", { p_event_ids: batch });
      if (error || !Array.isArray(data)) return;
      for (const row of data as { event_id: string; going: number; waitlisted: number; held?: number }[]) {
        counts.set(row.event_id, {
          going: row.going,
          waitlisted: row.waitlisted,
          held: typeof row.held === "number" ? row.held : null,
        });
      }
    }),
  );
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
        // A registration outlives the caller's right to see its event (a
        // private gathering after the invite is revoked): the row comes
        // back with no event. Such rows are not listed.
        return (data as unknown as (RegistrationRow & { events: EventRow | null })[]).filter(
          (row): row is MyGatherings["attending"][number] => row.events !== null,
        );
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

export interface HostIdentity {
  id: string;
  /** Unique among the caller's identities: same-named ones carry their slug. */
  name: string;
}

/**
 * The organizers the caller may create gatherings for: owner or admin,
 * oldest membership first. Staff can see an organizer's events but the
 * database refuses their inserts, so they are not offered here.
 */
export async function getHostIdentities(): Promise<HostIdentity[]> {
  const user = await currentUser();
  if (!user) return [];
  const { data, error } = await supabase
    .from("organizer_members")
    .select("organizer_id, organizers(display_name, slug)")
    .eq("user_id", user.id)
    .in("role", ["owner", "admin"])
    .is("revoked_at", null)
    .order("created_at", { ascending: true })
    .order("organizer_id", { ascending: true });
  if (error) throw error;
  const rows = (data as unknown as { organizer_id: string; organizers: { display_name: string; slug: string } | null }[]).map((row) => ({
    id: row.organizer_id,
    name: row.organizers?.display_name ?? "主辦人",
    slug: row.organizers?.slug ?? row.organizer_id,
  }));
  const shared = (name: string) => rows.filter((row) => row.name === name).length > 1;
  return rows.map((row) => ({ id: row.id, name: shared(row.name) ? `${row.name}（${row.slug}）` : row.name }));
}

/** A first-time host gets an organizer named after their profile. */
async function createOwnOrganizer(userId: string): Promise<string> {
  const { data: profile } = await supabase.from("users").select("display_name").eq("id", userId).maybeSingle();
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

/** The caller has several identities and has not said which one hosts. */
export class HostChoiceNeeded extends Error {}

/** Nobody answered, and looking the gathering up failed too: it may or may not exist. */
export class OutcomeUnknown extends Error {}

/** The gathering the caller created under this slug, if there is one. */
export async function findOwnEvent(slug: string): Promise<{ listed: boolean } | null> {
  const user = await currentUser();
  if (!user) return null;
  const { data, error } = await supabase.from("events").select("visibility").eq("slug", slug).eq("created_by_user_id", user.id).maybeSingle();
  if (error) throw error;
  return data ? { listed: (data as { visibility: string }).visibility === "public" } : null;
}

/**
 * `hostId` is one of getHostIdentities(); null means the page knew of none.
 * Safe to call again with the same slug after a failure: an identity made
 * by an earlier try is reused, and a gathering that was in fact created
 * counts as success. Throws OutcomeUnknown when it cannot tell.
 */
export async function createEvent(input: NewEvent, slug: string, hostId: string | null): Promise<string> {
  const user = await currentUser();
  if (!user) throw new Error("not signed in");
  let organizerId = hostId;
  if (!organizerId) {
    // What the page loaded may be out of date: an earlier try may have
    // made the identity and then failed, or lost the reply.
    const identities = await getHostIdentities();
    if (identities.length > 1) throw new HostChoiceNeeded();
    organizerId = identities[0]?.id ?? (await createOwnOrganizer(user.id));
  }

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
  if (error) {
    // No answer, or "that slug is taken": our own earlier try may have landed.
    if (wasRefused(error) && (error as { code?: string }).code !== "23505") throw error;
    let made: Awaited<ReturnType<typeof findOwnEvent>>;
    try {
      made = await findOwnEvent(slug);
    } catch (lookupError) {
      console.error(error, lookupError);
      throw new OutcomeUnknown();
    }
    if (!made) throw error;
  }
  return slug;
}

/**
 * `idempotencyKey` must stay the same when the same answers are sent again,
 * so a retry after a lost response returns the first registration.
 */
export async function registerForEvent(
  eventId: string,
  answers: Record<string, unknown>,
  idempotencyKey: string,
): Promise<void> {
  await call("register_for_event", {
    p_event_id: eventId,
    p_idempotency_key: idempotencyKey,
    p_answers: answers,
  });
}

/** True when the password unlocked the gathering for the signed-in caller. */
export async function unlockEvent(slug: string, password: string): Promise<boolean> {
  return Boolean(await call("verify_event_password_by_slug", { p_slug: slug, p_password: password }));
}

/**
 * Whether the server answered and said no. Anything else (no connection, a
 * gateway error) leaves the outcome unknown: the request may have landed.
 */
export function wasRefused(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code !== "";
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

/** A host-added entry has no account, so its held seat is confirmed by editing it. */
export function hostConfirm(row: RegistrationRow): Promise<unknown> {
  return row.user_id === null
    ? call("organizer_edit_manual_participant", { p_registration_id: row.id, p_display_name: null, p_contact: null, p_status: "confirmed" })
    : call("organizer_confirm_registration", { p_registration_id: row.id });
}
export const hostDecline = (id: string) => call("organizer_decline_registration", { p_registration_id: id });
export const hostAddGuest = (eventId: string, name: string, contact: string) =>
  call("organizer_add_manual_participant", {
    p_event_id: eventId,
    p_display_name: name,
    p_contact: contact || null,
    p_status: "confirmed",
  });

/**
 * Gives up a seat held for a host-added entry. Refused (55000) when the
 * entry is no longer awaiting confirmation, so a page that is behind
 * cannot remove a guest who was confirmed in the meantime.
 */
export const hostReleaseHold = (id: string) => call("organizer_release_manual_hold", { p_registration_id: id });

/** Self-registered and host-added rows are removed through different RPCs. */
export function hostRemove(row: RegistrationRow): Promise<unknown> {
  return row.user_id === null
    ? call("organizer_remove_manual_participant", { p_registration_id: row.id })
    : call("organizer_remove_registration", { p_registration_id: row.id });
}
