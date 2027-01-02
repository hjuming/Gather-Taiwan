// In-memory stand-in for the Supabase REST/Auth API, installed with
// Playwright's page.route. It lets every page be driven end to end without
// a database, and counts requests so tests can assert on round trips.

const SUPABASE_ORIGIN = "https://anklbpkyesdmsubyfcna.supabase.co";
const STORAGE_KEY = "sb-anklbpkyesdmsubyfcna-auth-token";
const ACTIVE = ["offered", "pending_organizer_confirmation", "confirmed", "waitlisted"];

export const HOST = { id: "00000000-0000-4000-8000-000000000001", name: "阿明" };
export const GUEST = { id: "00000000-0000-4000-8000-000000000002", name: "小美" };
const ORGANIZER_ID = "00000000-0000-4000-8000-0000000000a1";

let sequence = 100;
const nextId = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

function fakeJwt(userId) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = { sub: userId, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 };
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.signature`;
}

function subjectOf(authorization) {
  try {
    return JSON.parse(Buffer.from(authorization.split(".")[1], "base64url").toString()).sub ?? null;
  } catch {
    return null;
  }
}

function sessionFor(user) {
  return {
    access_token: fakeJwt(user.id),
    refresh_token: "refresh-token",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: {
      id: user.id,
      aud: "authenticated",
      role: "authenticated",
      email: `${user.id.slice(-4)}@example.test`,
      user_metadata: { name: user.name },
      app_metadata: {},
      created_at: "2026-01-01T00:00:00Z",
    },
  };
}

function isoIn(days, hour) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  date.setUTCHours(hour - 8, 30, 0, 0);
  return date.toISOString();
}

function makeEvent(overrides) {
  return {
    id: nextId(),
    organizer_id: ORGANIZER_ID,
    created_by_user_id: HOST.id,
    slug: "event-demo",
    title: "週五熱炒",
    summary: null,
    description: null,
    status: "published",
    visibility: "unlisted",
    confirmation_mode: "instant",
    timezone: "Asia/Taipei",
    starts_at: isoIn(5, 18),
    ends_at: isoIn(5, 21),
    registration_opens_at: null,
    registration_closes_at: null,
    location_name: "梅鑫海產店",
    location_address: "台南市中西區海安路二段",
    capacity: 12,
    fee_amount: "0",
    fee_mode: "free",
    fee_currency: "TWD",
    gathering_type: "friends_dinner",
    cover_image_url: null,
    payment_instructions: null,
    roster_visibility: "organizer_only",
    // The column's default since 20270101010000; an insert that names it wins.
    roster_show_capacity: true,
    invite_only: false,
    min_age: null,
    invite_reserved_seats: null,
    invite_pool_deadline: null,
    invite_pool_released_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeRegistration(event, overrides) {
  return {
    id: nextId(),
    event_id: event.id,
    user_id: null,
    status: "confirmed",
    seats: 1,
    seat_pool: "public",
    waitlisted_at: null,
    offered_at: null,
    offer_expires_at: null,
    payment_declared_at: null,
    display_name_snapshot: null,
    manual_display_name: null,
    manual_contact: null,
    added_by_user_id: null,
    created_at: new Date(Date.now() + sequence).toISOString(),
    ...overrides,
  };
}

/** A host with two gatherings; the first has a mixed roster. */
export function createBackend() {
  const rechao = makeEvent({ slug: "event-rechao", title: "週五熱炒", fee_amount: "500", description: "各付各的，先到先點菜。" });
  const breakfast = makeEvent({
    slug: "event-breakfast",
    title: "市場早餐",
    starts_at: isoIn(12, 8),
    ends_at: isoIn(12, 10),
    location_name: "水仙宮市場",
    location_address: null,
    capacity: null,
  });
  const past = makeEvent({ slug: "event-past", title: "中秋烤肉", starts_at: isoIn(-30, 18), ends_at: isoIn(-30, 21) });

  const registrations = [
    makeRegistration(rechao, { user_id: HOST.id, display_name_snapshot: HOST.name }),
    makeRegistration(rechao, { manual_display_name: "王小明", manual_contact: "0912-000-000", added_by_user_id: HOST.id }),
    makeRegistration(rechao, { manual_display_name: "陳怡君", added_by_user_id: HOST.id }),
    makeRegistration(rechao, { user_id: nextId(), display_name_snapshot: "林志豪" }),
    makeRegistration(rechao, { user_id: nextId(), display_name_snapshot: "張雅婷", status: "pending_organizer_confirmation" }),
    makeRegistration(breakfast, { user_id: HOST.id, display_name_snapshot: HOST.name }),
    makeRegistration(breakfast, { user_id: GUEST.id, display_name_snapshot: GUEST.name }),
  ];

  return {
    users: [HOST, GUEST],
    organizers: [{ id: ORGANIZER_ID, slug: "aming", display_name: HOST.name, owner: HOST.id }],
    // Extra organizer_members rows: { organizer_id, user_id, role, created_at }.
    memberships: [],
    events: [rechao, breakfast, past],
    registrations,
    // event_fields rows and the answers register_for_event stored.
    fields: [],
    answers: [],
    // "<userId>:<eventId>" pairs the user may not see (private, not invited).
    hidden: new Set(),
    // slug -> password that lifts `hidden` for whoever enters it.
    passwords: {},
    idempotency: new Map(),
    // "<userId>:<key>" -> registration id, for organizer_add_manual_participant_once.
    manualAdds: new Map(),
    // Paths of cover pictures sent to storage.
    uploads: [],
    // Faults to inject, first match wins: { on: "GET /rest/v1/event_fields",
    // times: 99, kind: "status" | "abort" | "lost" }. Reads are retried by
    // the client, so a read fault has to outlast the retries to be seen. "lost" runs the request
    // and then drops the response, as a connection cut on the way back would.
    faults: [],
    requests: [],
  };
}

/** What the Worker's /app/api/event-summary answers for a slug. */
export function eventSummary(state, slug) {
  const event = state.events.find((candidate) => candidate.slug === slug && candidate.status === "published" && candidate.visibility !== "private");
  if (!event) return null;
  const organizer = state.organizers.find((candidate) => candidate.id === event.organizer_id);
  const showCapacity = event.roster_show_capacity === true;
  return {
    organizerDisplayName: organizer?.display_name ?? null,
    // Attendance, as the Worker counts it: confirmed seats (the mock has no invitees).
    registrationCount: showCapacity ? headcount(state, event.id).going : null,
    capacity: event.capacity,
    showCapacity,
  };
}

export const ORGANIZER = ORGANIZER_ID;
export { makeEvent, makeRegistration, nextId };

function roleIn(state, organizerId, userId) {
  if (state.organizers.some((o) => o.id === organizerId && o.owner === userId)) return "owner";
  return state.memberships.find((m) => m.organizer_id === organizerId && m.user_id === userId)?.role ?? null;
}
const isAdmin = (state, organizerId, userId) => ["owner", "admin"].includes(roleIn(state, organizerId, userId));
const canSee = (state, event, userId) => !state.hidden.has(`${userId}:${event.id}`);

/** A PostgREST error reply, as { status, body }. */
class Refusal extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.reply = { status, body: { code, message, details: null, hint: null } };
  }
}

const lapsed = (row) => row.status === "offered" && row.offer_expires_at && new Date(row.offer_expires_at) < new Date();

function headcount(state, eventId) {
  const rows = state.registrations.filter((row) => row.event_id === eventId);
  const seats = (status) => rows.filter((row) => row.status === status).reduce((sum, row) => sum + row.seats, 0);
  // Like the SQL: an offer that has run out frees its seat at the next
  // sweep, unless someone on the waitlist is there to take it.
  const freed = Math.max(0, rows.filter(lapsed).length - seats("waitlisted"));
  return {
    going: seats("confirmed"),
    waitlisted: seats("waitlisted"),
    held: seats("confirmed") + seats("offered") + seats("pending_organizer_confirmation") - freed,
  };
}

/** sweep_event_locked: expire run-out offers, each seat going to the next in line. */
function sweep(state, eventId) {
  for (const row of state.registrations.filter((candidate) => candidate.event_id === eventId && lapsed(candidate))) {
    row.status = "offer_expired";
    const next = state.registrations.find((candidate) => candidate.event_id === eventId && candidate.status === "waitlisted");
    if (next) Object.assign(next, { status: "offered", offer_expires_at: new Date(Date.now() + 86400000).toISOString() });
  }
}

function parseFilters(url) {
  const filters = [];
  for (const [key, raw] of url.searchParams) {
    if (["select", "order", "limit", "offset"].includes(key)) continue;
    const [op, ...rest] = raw.split(".");
    const value = rest.join(".");
    if (op === "eq") filters.push((row) => String(row[key]) === value);
    else if (op === "in") {
      const values = value.replace(/^\(|\)$/g, "").split(",").map((item) => item.replace(/^"|"$/g, ""));
      filters.push((row) => values.includes(String(row[key])));
    } else if (op === "is" && value === "null") filters.push((row) => row[key] == null);
    else if (op === "gte") filters.push((row) => String(row[key]) >= value);
  }
  return (row) => filters.every((filter) => filter(row));
}

function tableRows(state, table, userId) {
  if (table === "events") return state.events.filter((event) => canSee(state, event, userId));
  if (table === "event_fields") {
    return state.fields.filter((field) => {
      const event = state.events.find((candidate) => candidate.id === field.event_id);
      return event && canSee(state, event, userId);
    });
  }
  if (table === "users") return state.users.filter((user) => user.id === userId);
  if (table === "organizer_members") {
    const owned = state.organizers
      .filter((organizer) => organizer.owner === userId)
      .map((organizer) => ({ organizer_id: organizer.id, user_id: userId, role: "owner", created_at: "2026-01-01T00:00:00Z" }));
    return [...state.memberships.filter((member) => member.user_id === userId), ...owned].map((member) => {
      const organizer = state.organizers.find((candidate) => candidate.id === member.organizer_id);
      return {
        revoked_at: null,
        ...member,
        organizers: { id: organizer.id, slug: organizer.slug, display_name: organizer.display_name },
      };
    });
  }
  if (table === "registrations") {
    const hosted = new Set(
      state.events.filter((event) => roleIn(state, event.organizer_id, userId)).map((event) => event.id),
    );
    // Like RLS: your own registration stays readable after the event itself
    // stops being visible to you, and the embedded event is then null.
    return state.registrations
      .filter((row) => row.user_id === userId || hosted.has(row.event_id))
      .map((row) => {
        const event = state.events.find((candidate) => candidate.id === row.event_id);
        return { ...row, events: event && canSee(state, event, userId) ? event : null };
      });
  }
  return [];
}

function rpc(state, name, args, userId) {
  const user = state.users.find((candidate) => candidate.id === userId);
  const isHostOf = (eventId) => {
    const event = state.events.find((candidate) => candidate.id === eventId);
    return Boolean(event && roleIn(state, event.organizer_id, userId));
  };
  const registration = (id) => state.registrations.find((row) => row.id === id);

  switch (name) {
    case "is_organizer_admin":
      return isAdmin(state, args.p_organizer_id, userId);
    case "sync_verified_email":
      return null;
    case "get_event_invitation_by_slug":
      // Only private invite-only gatherings answer here; none by default.
      return state.invitations?.[args.p_slug] ?? null;
    case "event_headcounts":
      // Mirrors the SQL: at most 100 ids; hosts always get a count, others
      // only when the event shares it and they can see the event.
      if (args.p_event_ids.length > 100) return [];
      return state.events
        .filter(
          (event) =>
            args.p_event_ids.includes(event.id) &&
            (isHostOf(event.id) || (event.roster_show_capacity && canSee(state, event, userId))),
        )
        .map((event) => ({ event_id: event.id, ...headcount(state, event.id) }));
    case "verify_event_password_by_slug": {
      const event = state.events.find((candidate) => candidate.slug === args.p_slug);
      if (!event || state.passwords[args.p_slug] !== args.p_password) return false;
      state.hidden.delete(`${userId}:${event.id}`);
      return true;
    }
    case "create_organizer": {
      const id = nextId();
      state.organizers.push({ id, slug: args.p_slug, display_name: args.p_display_name, owner: userId });
      return id;
    }
    case "register_for_event": {
      // The checks of the SQL function, in its order, with its messages.
      const replay = state.idempotency.get(`${userId}:${args.p_idempotency_key}`);
      if (replay) return replay;
      const event = state.events.find((candidate) => candidate.id === args.p_event_id);
      if (!event) throw new Refusal("P0002", "event not found");
      if (event.status !== "published" || new Date(event.registration_closes_at ?? event.starts_at) <= new Date()) {
        throw new Refusal("55000", "registration is not open for this event");
      }
      if (event.invite_only) throw new Refusal("42501", "this event requires an invitation", 403);
      if (event.min_age != null) throw new Refusal("22023", "a birth date is required to register for this event");
      if (state.registrations.some((row) => row.event_id === event.id && row.user_id === userId && ACTIVE.includes(row.status))) {
        throw new Refusal("23505", "an active registration already exists", 409);
      }
      const answers = args.p_answers ?? {};
      const fields = state.fields.filter((field) => field.event_id === event.id);
      const blank = (value) => value == null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
      if (fields.some((field) => field.is_required && blank(answers[field.field_key]))) {
        throw new Refusal("22023", "a required field is missing an answer");
      }
      sweep(state, event.id);
      const full = event.capacity != null && headcount(state, event.id).held >= event.capacity;
      const seated = event.confirmation_mode === "instant" ? "confirmed" : "pending_organizer_confirmation";
      const row = makeRegistration(event, {
        user_id: userId,
        display_name_snapshot: user?.name ?? null,
        status: full ? "waitlisted" : seated,
        waitlisted_at: full ? new Date().toISOString() : null,
      });
      state.registrations.push(row);
      for (const field of fields) {
        if (!blank(answers[field.field_key])) state.answers.push({ registration_id: row.id, field_key: field.field_key, value: answers[field.field_key] });
      }
      state.idempotency.set(`${userId}:${args.p_idempotency_key}`, row.id);
      return row.id;
    }
    case "declare_payment_for_registration":
      registration(args.p_registration_id).payment_declared_at = new Date().toISOString();
      return null;
    case "cancel_registration":
      registration(args.p_registration_id).status = "cancelled";
      return null;
    case "accept_offer":
    case "organizer_confirm_registration":
      registration(args.p_registration_id).status = "confirmed";
      return null;
    case "decline_offer":
    case "organizer_decline_registration":
      registration(args.p_registration_id).status = "declined";
      return null;
    case "organizer_remove_registration":
    case "organizer_release_manual_hold":
    case "organizer_remove_manual_participant": {
      const row = registration(args.p_registration_id);
      if (name === "organizer_release_manual_hold" && row.status !== "pending_organizer_confirmation") {
        throw new Refusal("55000", "this seat is no longer awaiting confirmation");
      }
      const heldSeat = ["offered", "pending_organizer_confirmation", "confirmed"].includes(row.status);
      row.status = "removed_by_organizer";
      // promote_next_waitlisted_locked: the longest wait gets the seat; an
      // entry without an account has it held for the host instead.
      const next = heldSeat && state.registrations.find((candidate) => candidate.event_id === row.event_id && candidate.status === "waitlisted");
      if (next) {
        Object.assign(next, next.user_id === null
          ? { status: "pending_organizer_confirmation" }
          : { status: "offered", offer_expires_at: new Date(Date.now() + 86400000).toISOString() });
      }
      return null;
    }
    case "update_event_capacity_settings": {
      const event = state.events.find((candidate) => candidate.id === args.p_event_id);
      if (!event || !isAdmin(state, event.organizer_id, userId)) throw new Refusal("42501", "not allowed", 403);
      Object.assign(event, {
        capacity: args.p_capacity,
        invite_reserved_seats: args.p_invite_reserved_seats,
        invite_pool_deadline: args.p_invite_pool_deadline,
      });
      return { event_id: event.id, capacity: event.capacity };
    }
    case "organizer_add_manual_participant_once": {
      // 20261230020000: one entry per request key; a full gathering waits.
      const made = state.manualAdds.get(`${userId}:${args.p_idempotency_key}`);
      if (made) return made;
      const event = state.events.find((candidate) => candidate.id === args.p_event_id);
      if (!isAdmin(state, event.organizer_id, userId)) throw new Refusal("42501", "only an owner or admin may manage the participant roster", 403);
      const full = event.capacity != null && headcount(state, event.id).held >= event.capacity;
      const row = makeRegistration(event, {
        manual_display_name: args.p_display_name,
        manual_contact: args.p_contact,
        added_by_user_id: userId,
        status: full ? "waitlisted" : "confirmed",
        waitlisted_at: full ? new Date().toISOString() : null,
      });
      state.registrations.push(row);
      state.manualAdds.set(`${userId}:${args.p_idempotency_key}`, row.id);
      return row.id;
    }
    case "organizer_add_manual_participant": {
      const event = state.events.find((candidate) => candidate.id === args.p_event_id);
      const row = makeRegistration(event, {
        manual_display_name: args.p_display_name,
        manual_contact: args.p_contact,
        added_by_user_id: userId,
        status: args.p_status ?? "confirmed",
      });
      state.registrations.push(row);
      return row.id;
    }
    case "organizer_edit_manual_participant": {
      const row = registration(args.p_registration_id);
      if (args.p_display_name != null) row.manual_display_name = args.p_display_name;
      if (args.p_contact != null) row.manual_contact = args.p_contact;
      if (args.p_status != null) row.status = args.p_status;
      return null;
    }
    case "cancel_event":
      state.events.find((candidate) => candidate.id === args.p_event_id).status = "cancelled";
      return null;
    default:
      return null;
  }
}

/**
 * @param {import('playwright').Page} page
 * @param {ReturnType<typeof createBackend>} state
 * @param {{ user?: {id: string, name: string} | null, latency?: number }} options
 */
export async function installBackend(page, state, { user = HOST, latency = 0 } = {}) {
  if (user) {
    await page.addInitScript(
      ([key, value]) => {
        if (!sessionStorage.getItem("e2e-signed-out")) localStorage.setItem(key, value);
      },
      [STORAGE_KEY, JSON.stringify(sessionFor(user))],
    );
  }

  await page.route(`${SUPABASE_ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    state.requests.push(`${method} ${url.pathname}`);
    if (latency) await new Promise((resolve) => setTimeout(resolve, latency));

    // supabase-js retries failed reads by itself; Retry-After: 0 keeps an
    // injected 503 from costing the test its back-off seconds.
    const json = (body, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "retry-after", "retry-after": "0" },
        body: JSON.stringify(body),
      });

    if (method === "OPTIONS") {
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
        },
      });
    }

    const authorization = request.headers().authorization ?? "";
    const userId = subjectOf(authorization);

    const fault = state.faults.find((candidate) => candidate.times > 0 && `${method} ${url.pathname}`.includes(candidate.on));
    if (fault) fault.times -= 1;
    if (fault?.kind === "status") return json({ message: "upstream unavailable" }, 503);
    if (fault?.kind === "status-backoff") {
      // No Retry-After: the client falls back to its own back-off.
      return route.fulfill({ status: 503, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: '{"message":"upstream unavailable"}' });
    }
    // A read that answers, but from before the last write.
    if (fault?.kind === "empty") return json([]);
    if (fault?.kind === "slow") await new Promise((resolve) => setTimeout(resolve, fault.ms));
    if (fault?.kind === "abort") return route.abort("connectionreset");

    if (url.pathname === "/auth/v1/user") {
      const current = state.users.find((candidate) => candidate.id === userId);
      return current ? json(sessionFor(current).user) : json({ msg: "invalid" }, 401);
    }
    if (url.pathname === "/auth/v1/logout") {
      await page.evaluate(() => sessionStorage.setItem("e2e-signed-out", "1")).catch(() => {});
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
    }
    if (url.pathname.startsWith("/auth/v1/")) return json(user ? sessionFor(user) : {});

    const rpcMatch = url.pathname.match(/^\/rest\/v1\/rpc\/(.+)$/);
    if (rpcMatch) {
      const duplicate = { code: "23505", message: 'duplicate key value violates unique constraint "idempotency_requests_pkey"' };
      // The loser of two identical requests: refused, and nothing done by it.
      if (fault?.kind === "conflict") return json(duplicate, 409);
      let result;
      try {
        result = rpc(state, rpcMatch[1], request.postDataJSON() ?? {}, userId);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return json(error.reply.body, error.reply.status);
      }
      // "conflict-after": the twin request won; this one is told 23505.
      if (fault?.kind === "conflict-after") return json(duplicate, 409);
      return fault?.kind === "lost" ? route.abort("connectionreset") : json(result);
    }

    if (url.pathname.startsWith("/storage/v1/object/")) {
      if (method === "POST") state.uploads.push(url.pathname.replace("/storage/v1/object/", ""));
      return json({ Key: url.pathname.replace("/storage/v1/object/", "") });
    }

    const table = url.pathname.replace("/rest/v1/", "");
    const wantsObject = (request.headers().accept ?? "").includes("vnd.pgrst.object");

    if (method === "POST" && table === "events") {
      // Like the events_insert_admin policy: staff may not create.
      if (!isAdmin(state, request.postDataJSON().organizer_id, userId)) {
        return json({ code: "42501", message: 'new row violates row-level security policy for table "events"' }, 403);
      }
      if (state.events.some((existing) => existing.slug === request.postDataJSON().slug)) {
        return json({ code: "23505", message: 'duplicate key value violates unique constraint "events_slug_key"' }, 409);
      }
      const event = makeEvent({ ...request.postDataJSON(), fee_amount: String(request.postDataJSON().fee_amount ?? 0) });
      state.events.push(event);
      if (fault?.kind === "lost") return route.abort("connectionreset");
      return json(wantsObject ? event : [event], 201);
    }
    if (method === "POST" && table === "users") {
      return json(null, 201);
    }

    const rows = tableRows(state, table, userId).filter(parseFilters(url));
    if (method === "PATCH") {
      for (const row of rows) Object.assign(row, request.postDataJSON());
    }
    for (const term of (url.searchParams.get("order") ?? "").split(",").filter(Boolean).reverse()) {
      const [column, direction] = term.split(".");
      rows.sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (direction === "desc" ? -1 : 1));
    }
    if (wantsObject) return rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", message: "no rows" }, 406);
    return json(rows);
  });
}
