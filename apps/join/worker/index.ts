import { withSecurityHeaders } from "./response-security";
import { handleLineAuthCallback, handleLineAuthStart, type LineAuthEnv } from "./line-auth";

interface Env extends LineAuthEnv {
  SUPABASE_PUBLISHABLE_KEY?: string;
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

const LINE_AUTH_START_PATHS = new Set([
  "/app/auth/line/start",
  "/app/auth/line/authorize",
]);
const LINE_AUTH_CALLBACK_PATHS = new Set([
  "/app/auth/line/callback",
  "/app/line/callback",
]);
const PUBLIC_EVENTS_PATH = "/app/api/public-events";
const FALLBACK_PUBLISHABLE_KEY = "sb_publishable_Qc-0shSK0ISVXiWmo8AtaQ_Wmu_5xU7";
// The Workers Route matches the full "/app/*" path, but the Vite build
// output (dist/client) is flat — index.html and assets/ sit at its root,
// not under an "app/" subdirectory. The ASSETS binding matches requests
// against files in that directory literally, so the "/app" prefix has to
// be stripped before handing the request off, or every asset request
// (JS/CSS) 404s into the SPA fallback and comes back as text/html.
const ASSET_PATH_PREFIX = "/app";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === PUBLIC_EVENTS_PATH) {
      return withSecurityHeaders(await handlePublicEvents(request, env), { includeCacheControl: false });
    }

    if (LINE_AUTH_START_PATHS.has(url.pathname)) {
      return withSecurityHeaders(await handleLineAuthStart(request, env));
    }
    if (LINE_AUTH_CALLBACK_PATHS.has(url.pathname)) {
      return withSecurityHeaders(await handleLineAuthCallback(request, env));
    }

    const assetUrl = new URL(request.url);
    if (assetUrl.pathname.startsWith(ASSET_PATH_PREFIX)) {
      assetUrl.pathname = assetUrl.pathname.slice(ASSET_PATH_PREFIX.length) || "/";
    }
    const assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
    if (assetResponse.status === 404 && !assetUrl.pathname.startsWith("/assets/")) {
      const indexUrl = new URL(assetUrl);
      indexUrl.pathname = "/";
      indexUrl.search = "";
      return withSecurityHeaders(await env.ASSETS.fetch(new Request(indexUrl, request)));
    }
    return withSecurityHeaders(assetResponse);
  },
};

async function handlePublicEvents(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", Allow: "GET", "Cache-Control": "no-store" },
    });
  }

  const headers = {
    apikey: env.SUPABASE_PUBLISHABLE_KEY ?? FALLBACK_PUBLISHABLE_KEY,
    Accept: "application/json",
  };
  // "Open for sign-up", the same three conditions as the database's
  // event_registration_is_open(): a gathering whose sign-up has closed is
  // not something to invite people to, even before it ends.
  // An ISO timestamp has no "," or ")", so it needs no quoting inside and=().
  const now = new Date().toISOString();
  const query = new URLSearchParams({
    select: "id,slug,title,starts_at,ends_at,registration_closes_at,location_name,location_address,capacity",
    status: "eq.published",
    visibility: "eq.public",
    starts_at: `gt.${now}`,
    and:
      `(or(registration_opens_at.is.null,registration_opens_at.lte.${now}),` +
      `or(registration_closes_at.is.null,registration_closes_at.gt.${now}))`,
    order: "starts_at.asc",
    limit: "24",
  });

  // Any failure here is "unavailable", never an empty list: the page must be
  // able to tell "no gatherings" from "could not find out".
  let rows: Record<string, unknown>[];
  try {
    const response = await fetch(`${env.SUPABASE_URL}/rest/v1/events?${query.toString()}`, { headers });
    const payload = response.ok ? ((await response.json()) as unknown) : null;
    if (!Array.isArray(payload)) throw new Error("events lookup failed");
    rows = payload as Record<string, unknown>[];
  } catch {
    return new Response(JSON.stringify({ error: "public_events_unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  const going = await fetchGoing(env, headers, rows.map((row) => row.id).filter((id) => typeof id === "string"));

  const text = (value: unknown) => (typeof value === "string" ? value : "");
  // The lookups above took time, and the reply may sit in a cache after
  // that. So: check again against the clock as it is now, tell the page
  // when each sign-up closes so it can drop the entry itself, and let no
  // cache keep the list past the next closing.
  const answeredAt = Date.now();
  const events = rows
    .map((row) => ({
      slug: text(row.slug),
      title: text(row.title),
      starts_at: text(row.starts_at),
      ends_at: text(row.ends_at),
      closes_at: closesAt(text(row.starts_at), text(row.registration_closes_at)),
      location_name: text(row.location_name) || null,
      location_address: text(row.location_address) || null,
      capacity: typeof row.capacity === "number" ? row.capacity : null,
      going: going.get(text(row.id)) ?? null,
    }))
    .filter((event) => event.slug && event.title && event.starts_at && event.ends_at && Date.parse(event.closes_at) > answeredAt);

  const nextClosing = Math.min(...events.map((event) => Date.parse(event.closes_at)));
  const maxAge = Math.min(PUBLIC_EVENTS_MAX_AGE, Math.floor((nextClosing - answeredAt) / 1000));
  return new Response(JSON.stringify(events), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": maxAge >= 1 ? `public, max-age=${maxAge}, s-maxage=${maxAge}` : "no-store",
    },
  });
}

const PUBLIC_EVENTS_MAX_AGE = 60;

/**
 * When sign-up closes: its deadline, or the start time when there is none
 * or the deadline is later, as in the database's event_registration_is_open().
 */
function closesAt(startsAt: string, registrationClosesAt: string): string {
  const start = Date.parse(startsAt);
  const deadline = Date.parse(registrationClosesAt);
  return new Date(Number.isNaN(deadline) ? start : Math.min(start, deadline)).toISOString();
}

/**
 * Attendance per event id. The count is an extra: whatever goes wrong with
 * it, the events are still listed, with the count unknown (absent here,
 * null in the response) rather than 0.
 */
async function fetchGoing(env: Env, headers: Record<string, string>, eventIds: string[]): Promise<Map<string, number>> {
  const going = new Map<string, number>();
  if (eventIds.length === 0) return going;
  try {
    const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/event_headcounts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ p_event_ids: eventIds }),
    });
    if (!response.ok) return going;
    const payload = (await response.json()) as unknown;
    for (const row of (Array.isArray(payload) ? payload : []) as Record<string, unknown>[]) {
      if (typeof row.event_id === "string" && typeof row.going === "number") going.set(row.event_id, row.going);
    }
  } catch {
    going.clear();
  }
  return going;
}
