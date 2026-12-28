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
    fee_currency: "TWD",
    payment_instructions: null,
    roster_visibility: "organizer_only",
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
    events: [rechao, breakfast, past],
    registrations,
    requests: [],
  };
}

function headcount(state, eventId) {
  const rows = state.registrations.filter((row) => row.event_id === eventId);
  const seats = (status) => rows.filter((row) => row.status === status).reduce((sum, row) => sum + row.seats, 0);
  return { going: seats("confirmed"), waitlisted: seats("waitlisted") };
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
  if (table === "events") return state.events;
  if (table === "event_fields") return [];
  if (table === "users") return state.users.filter((user) => user.id === userId);
  if (table === "organizer_members") {
    return state.organizers
      .filter((organizer) => organizer.owner === userId)
      .map((organizer) => ({
        organizer_id: organizer.id,
        user_id: userId,
        role: "owner",
        revoked_at: null,
        organizers: { id: organizer.id, slug: organizer.slug, display_name: organizer.display_name },
      }));
  }
  if (table === "registrations") {
    const hosted = new Set(
      state.events
        .filter((event) => state.organizers.some((o) => o.id === event.organizer_id && o.owner === userId))
        .map((event) => event.id),
    );
    return state.registrations
      .filter((row) => row.user_id === userId || hosted.has(row.event_id))
      .map((row) => ({ ...row, events: state.events.find((event) => event.id === row.event_id) }));
  }
  return [];
}

function rpc(state, name, args, userId) {
  const user = state.users.find((candidate) => candidate.id === userId);
  const isHostOf = (eventId) => {
    const event = state.events.find((candidate) => candidate.id === eventId);
    return Boolean(event && state.organizers.some((o) => o.id === event.organizer_id && o.owner === userId));
  };
  const registration = (id) => state.registrations.find((row) => row.id === id);

  switch (name) {
    case "is_organizer_admin":
      return state.organizers.some((o) => o.id === args.p_organizer_id && o.owner === userId);
    case "event_headcounts":
      // Mirrors the SQL: hosts always get a count, others only when shared.
      return state.events
        .filter((event) => args.p_event_ids.includes(event.id) && (isHostOf(event.id) || event.roster_show_capacity))
        .map((event) => ({ event_id: event.id, ...headcount(state, event.id) }));
    case "create_organizer": {
      const id = nextId();
      state.organizers.push({ id, slug: args.p_slug, display_name: args.p_display_name, owner: userId });
      return id;
    }
    case "register_for_event": {
      const event = state.events.find((candidate) => candidate.id === args.p_event_id);
      const full = event.capacity != null && headcount(state, event.id).going >= event.capacity;
      const row = makeRegistration(event, {
        user_id: userId,
        display_name_snapshot: user?.name ?? null,
        status: full ? "waitlisted" : "confirmed",
        waitlisted_at: full ? new Date().toISOString() : null,
      });
      state.registrations.push(row);
      return row.id;
    }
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
    case "organizer_remove_manual_participant":
      registration(args.p_registration_id).status = "removed_by_organizer";
      return null;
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

    const json = (body, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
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
    if (rpcMatch) return json(rpc(state, rpcMatch[1], request.postDataJSON() ?? {}, userId));

    const table = url.pathname.replace("/rest/v1/", "");
    const wantsObject = (request.headers().accept ?? "").includes("vnd.pgrst.object");

    if (method === "POST" && table === "events") {
      const event = makeEvent({ ...request.postDataJSON(), fee_amount: String(request.postDataJSON().fee_amount ?? 0) });
      state.events.push(event);
      return json(wantsObject ? event : [event], 201);
    }
    if (method === "POST" && table === "users") {
      return json(null, 201);
    }

    const rows = tableRows(state, table, userId).filter(parseFilters(url));
    if (wantsObject) return rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", message: "no rows" }, 406);
    return json(rows);
  });
}
