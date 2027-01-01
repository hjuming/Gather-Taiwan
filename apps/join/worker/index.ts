import { withSecurityHeaders } from "./response-security";
import { handleLineAuthCallback, handleLineAuthStart, type LineAuthEnv } from "./line-auth";
import { isAllowedCoverImageUrl } from "../shared/event-cover-policy";
import { getEventSocialDescription, getEventSocialFacts, type EventFeeMode } from "../shared/event-social-facts";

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
const EVENT_SUMMARY_PATH = "/app/api/event-summary";
const STAGING_DEV_SESSION_PATH = "/app/__dev/session";
const EVENT_DOCUMENT_PATTERN = /^\/app\/e\/([a-z0-9][a-z0-9-]{2,95})\/?$/;
const FALLBACK_PUBLISHABLE_KEY = "sb_publishable_Qc-0shSK0ISVXiWmo8AtaQ_Wmu_5xU7";
const DEFAULT_EVENT_OG_IMAGE = "/uploads/gather-home-hero-documentary-v1.jpg";
const EVENT_OG_IMAGES: Record<string, string> = {
  friends_dinner: "/uploads/gather-neo-rechao-cheers-v1.jpg",
  class_reunion: "/uploads/gather-harbor-dinner-documentary-v1.jpg",
  family_gathering: "/uploads/gather-local-banquet-v1.jpg",
  birthday_celebration: "/uploads/gather-moonlight-charcoal-v1.jpg",
  reading_workshop: "/uploads/gather-tea-table-v1.jpg",
  interest_meetup: "/uploads/gather-winter-table-v1.jpg",
  market_breakfast: "/uploads/gather-market-morning-documentary-v1.jpg",
  harbor_dinner: "/uploads/gather-harbor-dinner-documentary-v1.jpg",
  rechao: "/uploads/gather-neo-rechao-cheers-v1.jpg",
  moonlight_grill: "/uploads/gather-moonlight-charcoal-v1.jpg",
  riverside_picnic: "/uploads/gather-bg-riverside-table-v1.jpg",
  local_banquet: "/uploads/gather-local-banquet-v1.jpg",
  winter_hotpot: "/uploads/gather-winter-table-v1.jpg",
  temple_festival: "/uploads/gather-bg-local-festival-supply-v1.jpg",
  tea_table: "/uploads/gather-tea-table-v1.jpg",
  other: DEFAULT_EVENT_OG_IMAGE,
};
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
    if (url.pathname === EVENT_SUMMARY_PATH) {
      return withSecurityHeaders(await handleEventSummary(request, env), { includeCacheControl: false });
    }
    // The development session endpoint belongs only to the separately deployed
    // staging worker. Keep production fail-closed with a deterministic 404
    // instead of forwarding POST requests into the Assets runtime.
    if (url.pathname === STAGING_DEV_SESSION_PATH) {
      return withSecurityHeaders(new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      }), { includeCacheControl: false });
    }
    const eventDocumentMatch = EVENT_DOCUMENT_PATTERN.exec(url.pathname);
    if (request.method === "GET" && eventDocumentMatch) {
      return withSecurityHeaders(await handleEventDocument(request, env, eventDocumentMatch[1]), {
        includeCacheControl: false,
      });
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

interface SocialEvent {
  title: string;
  summary: string | null;
  starts_at: string;
  ends_at: string;
  location_name: string | null;
  location_address: string | null;
  fee_amount: string | number;
  fee_mode: EventFeeMode | null;
  payment_instructions: string | null;
  capacity: number | null;
  gathering_type: string | null;
  cover_image_url: string | null;
  visibility: "public" | "unlisted" | "private";
}

async function handleEventDocument(request: Request, env: Env, slug: string): Promise<Response> {
  const assetUrl = new URL(request.url);
  assetUrl.pathname = assetUrl.pathname.slice(ASSET_PATH_PREFIX.length) || "/";
  let assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
  if (assetResponse.status === 404) {
    assetUrl.pathname = "/";
    assetUrl.search = "";
    assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
  }
  if (!assetResponse.ok || !env.SUPABASE_SERVICE_ROLE_KEY) return assetResponse;

  const event = await getSocialEvent(env, slug);
  if (!event) return assetResponse;

  const imageUrl = getSocialImageUrl(request, event);
  const canonicalUrl = new URL(`/app/e/${encodeURIComponent(slug)}`, request.url).toString();
  const facts = getEventSocialFacts(event);
  const title = facts.title;
  const description = getEventSocialDescription(event);
  const imageType = imageUrl.endsWith(".png") ? "image/png" : imageUrl.endsWith(".webp") ? "image/webp" : "image/jpeg";
  const html = await assetResponse.text();
  const socialHead = [
    `<meta name="description" content="${escapeHtml(description)}" />`,
    `<meta name="robots" content="${event.visibility === "private" ? "noindex, nofollow" : "index, follow"}" />`,
    `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="聚場台灣 Gather Taiwan" />`,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
    `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`,
    `<meta property="og:image" content="${escapeHtml(imageUrl)}" />`,
    `<meta property="og:image:secure_url" content="${escapeHtml(imageUrl)}" />`,
    `<meta property="og:image:type" content="${imageType}" />`,
    // Event covers may be organizer-uploaded and are not guaranteed to be
    // 1200x630. Omit dimensions unless we have measured the selected asset;
    // declaring a guessed size causes social crawlers to render a distorted
    // preview for custom covers.
    `<meta property="og:image:alt" content="${escapeHtml(`${event.title}｜聚場台灣活動代表圖`)}" />`,
    `<meta property="og:locale" content="zh_TW" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(imageUrl)}" />`,
  ].join("\n    ");
  const output = html.replace("</head>", `    ${socialHead}\n  </head>`);
  const headers = new Headers(assetResponse.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "public, max-age=60, s-maxage=60");
  if (event.visibility === "private") headers.set("X-Robots-Tag", "noindex, nofollow");
  return new Response(output, { status: assetResponse.status, headers });
}

async function getSocialEvent(env: Env, slug: string): Promise<SocialEvent | null> {
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (serviceRoleKey) {
    const query = new URLSearchParams({
      select: "title,summary,starts_at,ends_at,location_name,location_address,fee_amount,fee_mode,payment_instructions,capacity,gathering_type,cover_image_url,visibility",
      slug: `eq.${slug}`,
      status: "eq.published",
      limit: "1",
    });
    const response = await fetch(`${env.SUPABASE_URL}/rest/v1/events?${query.toString()}`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: "application/json",
      },
    });
    if (response.ok) {
      const rows = (await response.json()) as Array<Partial<SocialEvent>>;
      const event = normalizeSocialEvent(rows[0]);
      if (event) return event;
    }
  }

  // Private invitation pages are intentionally hidden from the base-table REST
  // path. Reuse the existing narrowly-shaped anonymous invitation RPC so social
  // crawlers can receive event metadata without exposing the roster or secrets.
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY ?? FALLBACK_PUBLISHABLE_KEY;
  const invitationResponse = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/get_event_invitation_by_slug`, {
    method: "POST",
    headers: {
      apikey: publishableKey,
      Authorization: `Bearer ${publishableKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ p_slug: slug, p_guest_key: null }),
  });
  if (!invitationResponse.ok) return null;
  return normalizeSocialEvent((await invitationResponse.json()) as Partial<SocialEvent>);
}

function normalizeSocialEvent(row: Partial<SocialEvent> | undefined): SocialEvent | null {
  if (!row || typeof row.title !== "string" || typeof row.starts_at !== "string" || typeof row.ends_at !== "string") return null;
  if (row.visibility !== "public" && row.visibility !== "unlisted" && row.visibility !== "private") return null;
  return {
    title: row.title,
    summary: typeof row.summary === "string" ? row.summary : null,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    location_name: typeof row.location_name === "string" ? row.location_name : null,
    location_address: typeof row.location_address === "string" ? row.location_address : null,
    fee_amount: typeof row.fee_amount === "string" || typeof row.fee_amount === "number" ? row.fee_amount : 0,
    fee_mode: row.fee_mode === "free" || row.fee_mode === "fixed" || row.fee_mode === "on_site_split" ? row.fee_mode : null,
    payment_instructions: typeof row.payment_instructions === "string" ? row.payment_instructions : null,
    capacity: typeof row.capacity === "number" ? row.capacity : null,
    gathering_type: typeof row.gathering_type === "string" ? row.gathering_type : null,
    cover_image_url: typeof row.cover_image_url === "string" ? row.cover_image_url : null,
    visibility: row.visibility,
  };
}

function getSocialImageUrl(request: Request, event: SocialEvent): string {
  const candidate = event.cover_image_url?.trim();
  const imagePath = candidate && isAllowedCoverImageUrl(candidate)
    ? candidate
    : EVENT_OG_IMAGES[event.gathering_type ?? ""] ?? DEFAULT_EVENT_OG_IMAGE;
  return new URL(imagePath, request.url).toString();
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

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
    select:
      "id,slug,title,starts_at,ends_at,registration_closes_at,location_name,location_address," +
      "capacity,fee_amount,gathering_type,cover_image_url",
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
    .map((row) => {
      const feeAmount = typeof row.fee_amount === "number" || typeof row.fee_amount === "string"
        ? Number(row.fee_amount)
        : Number.NaN;
      return {
        slug: text(row.slug),
        title: text(row.title),
        starts_at: text(row.starts_at),
        ends_at: text(row.ends_at),
        closes_at: closesAt(text(row.starts_at), text(row.registration_closes_at)),
        location_name: text(row.location_name) || null,
        location_address: text(row.location_address) || null,
        capacity: typeof row.capacity === "number" ? row.capacity : null,
        fee_amount: Number.isFinite(feeAmount) ? feeAmount : null,
        gathering_type: /^[a-z][a-z0-9_]{1,39}$/.test(text(row.gathering_type)) ? text(row.gathering_type) : null,
        cover_image_url: isAllowedCoverImageUrl(text(row.cover_image_url)) ? text(row.cover_image_url) : null,
        going: going.get(text(row.id)) ?? null,
      };
    })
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
 * Attendance per event id, from event_headcounts() with the public key.
 * The count is an extra: whatever goes wrong with it, the events are still
 * listed, with the count unknown (absent here, null in the response)
 * rather than 0.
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

async function handleEventSummary(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", Allow: "GET", "Cache-Control": "no-store" },
    });
  }

  const slug = new URL(request.url).searchParams.get("slug")?.trim() ?? "";
  if (!/^[a-z0-9][a-z0-9-]{2,95}$/.test(slug)) {
    return new Response(JSON.stringify({ error: "invalid_slug" }), {
      status: 400,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    return new Response(JSON.stringify({ error: "event_summary_unavailable" }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  const headers = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    Accept: "application/json",
  };
  const eventQuery = new URLSearchParams({
    select: "id,organizer_id,capacity,roster_show_capacity",
    slug: `eq.${slug}`,
    status: "eq.published",
    visibility: "in.(public,unlisted)",
    limit: "1",
  });
  const eventResponse = await fetch(`${env.SUPABASE_URL}/rest/v1/events?${eventQuery.toString()}`, { headers });
  if (!eventResponse.ok) return eventSummaryUnavailable();

  const events = (await eventResponse.json()) as Array<{
    id?: string;
    organizer_id?: string;
    capacity?: number | null;
    roster_show_capacity?: boolean;
  }>;
  const event = events[0];
  if (!event?.id || !event.organizer_id) {
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  const organizerQuery = new URLSearchParams({
    select: "display_name",
    id: `eq.${event.organizer_id}`,
    limit: "1",
  });
  const organizerResponse = await fetch(`${env.SUPABASE_URL}/rest/v1/organizers?${organizerQuery.toString()}`, { headers });
  if (!organizerResponse.ok) return eventSummaryUnavailable();
  const organizers = (await organizerResponse.json()) as Array<{ display_name?: string | null }>;
  const organizerDisplayName = organizers[0]?.display_name?.trim() || null;

  // The host's "顯示人數" switch. A gathering without a limit still has a
  // count to show; only the "/ limit" part is missing.
  const showCapacity = event.roster_show_capacity === true;
  let registrationCount: number | null = null;
  if (showCapacity) {
    const registrationQuery = new URLSearchParams({
      select: "seats",
      event_id: `eq.${event.id}`,
      // Attendance is who is coming: confirmed seats, plus invitees who
      // answered yes below. Held and waiting seats are not attendance.
      status: "eq.confirmed",
    });
    const registrationResponse = await fetch(
      `${env.SUPABASE_URL}/rest/v1/registrations?${registrationQuery.toString()}`,
      { headers },
    );
    if (!registrationResponse.ok) return eventSummaryUnavailable();
    const registrations = (await registrationResponse.json()) as Array<{ seats?: number | null }>;
    const inviteeQuery = new URLSearchParams({
      select: "id",
      event_id: `eq.${event.id}`,
      response: "eq.attending",
      revoked_at: "is.null",
    });
    const inviteeResponse = await fetch(
      `${env.SUPABASE_URL}/rest/v1/event_invitation_targets?${inviteeQuery.toString()}`,
      { headers },
    );
    if (!inviteeResponse.ok) return eventSummaryUnavailable();
    const invitees = (await inviteeResponse.json()) as unknown[];
    registrationCount = registrations.reduce(
      (total, registration) => total + Math.max(1, Number(registration.seats) || 1),
      0,
    ) + invitees.length;
  }

  return new Response(JSON.stringify({
    organizerDisplayName,
    registrationCount,
    capacity: typeof event.capacity === "number" ? event.capacity : null,
    showCapacity,
  }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function eventSummaryUnavailable(): Response {
  return new Response(JSON.stringify({ error: "event_summary_unavailable" }), {
    status: 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
