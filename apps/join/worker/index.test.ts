import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index";

// The public list depends on the clock (only gatherings still open for
// sign-up are listed), so every test runs at a fixed time: before the
// fixture gathering below starts.
const NOW = "2026-08-01T00:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Worker asset response security headers", () => {
  const publicEvent = {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "event-20260817-qwq",
    title: "泰山高中同學會",
    starts_at: "2026-08-17T10:30:00.000Z",
    ends_at: "2026-08-17T13:30:00.000Z",
    location_name: "神牛燒肉建國店",
    location_address: "台北市中山區建國北路二段88號",
    capacity: 30,
    organizer_id: "must-not-leak",
  };
  const publicEventsEnv = {
        ASSETS: { fetch: async () => new Response("should not serve assets") },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("returns only safe fields plus the attendance count for public map events", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/rpc/event_headcounts")
        ? json([{ event_id: publicEvent.id, going: 12, waitlisted: 3 }])
        : json([publicEvent]));
    vi.stubGlobal("fetch", fetchMock);

    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/api/public-events"),
      publicEventsEnv,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");
    expect(await response.json()).toEqual([{
      slug: "event-20260817-qwq",
      title: "泰山高中同學會",
      starts_at: "2026-08-17T10:30:00.000Z",
      ends_at: "2026-08-17T13:30:00.000Z",
      closes_at: "2026-08-17T10:30:00.000Z",
      location_name: "神牛燒肉建國店",
      location_address: "台北市中山區建國北路二段88號",
      capacity: 30,
      going: 12,
    }]);
    const [eventsUrl, eventsInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(eventsUrl).toContain("status=eq.published");
    expect(eventsUrl).toContain("visibility=eq.public");
    expect(eventsInit.headers).toMatchObject({ apikey: "sb_publishable_test" });
    const [, countsInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(String(countsInit.body))).toEqual({ p_event_ids: [publicEvent.id] });
  });

  it("still lists public events when the attendance count is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.includes("/rpc/event_headcounts") ? json({ code: "PGRST202" }, 404) : json([publicEvent])));

    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/api/public-events"),
      publicEventsEnv,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([{ slug: "event-20260817-qwq", going: null }]);
  });

  it.each([
    ["the connection drops", () => Promise.reject(new TypeError("network down"))],
    ["the body is not JSON", () => Promise.resolve(new Response("<html>bad gateway</html>", { status: 200 }))],
    ["the body is not a list", () => Promise.resolve(json({ message: "unexpected" }))],
  ])("still lists public events, with unknown counts, when %s on the count lookup", async (_label, countReply) => {
    vi.stubGlobal("fetch", vi.fn((url: string) =>
      url.includes("/rpc/event_headcounts") ? countReply() : Promise.resolve(json([publicEvent]))));

    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/api/public-events"),
      publicEventsEnv,
    );

    expect(response.status).toBe(200);
    // Unknown must stay null: 0 would claim nobody is coming.
    expect(await response.json()).toMatchObject([{ slug: "event-20260817-qwq", going: null }]);
  });

  it.each([
    ["the connection drops", () => Promise.reject(new TypeError("network down"))],
    ["the body is not JSON", () => Promise.resolve(new Response("<html>bad gateway</html>", { status: 200 }))],
  ])("answers 502, not an empty list, when %s on the events lookup", async (_label, eventsReply) => {
    vi.stubGlobal("fetch", vi.fn(() => eventsReply()));

    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/api/public-events"),
      publicEventsEnv,
    );

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "public_events_unavailable" });
  });

  it("lists only gatherings that still take sign-ups", async () => {
    const fetchMock = vi.fn(async (url: string) => (url.includes("/rpc/") ? json([]) : json([publicEvent])));
    vi.stubGlobal("fetch", fetchMock);

    await worker.fetch(new Request("https://gather.wedopr.com/app/api/public-events"), publicEventsEnv);

    const query = new URL((fetchMock.mock.calls[0] as unknown as [string])[0]).searchParams;
    expect(query.get("status")).toBe("eq.published");
    // Same three conditions as event_registration_is_open().
    expect(query.get("starts_at")).toMatch(/^gt\./);
    expect(query.get("and")).toMatch(
      /^\(or\(registration_opens_at\.is\.null,registration_opens_at\.lte\.[^,)"]+\),or\(registration_closes_at\.is\.null,registration_closes_at\.gt\.[^,)"]+\)\)$/,
    );
  });

  describe("sign-up closing around the request (review round 2, F)", () => {
    const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();
    const listed = (overrides: Record<string, unknown>) => ({ ...publicEvent, ...overrides });
    const ask = () => worker.fetch(new Request("https://gather.wedopr.com/app/api/public-events"), publicEventsEnv);

    it("drops a gathering that started while the counts were being fetched", async () => {
      const startsSoon = listed({ id: "a", slug: "starts-soon", starts_at: at(1), ends_at: at(7200) });
      const open = listed({ id: "b", slug: "still-open", starts_at: at(86400), ends_at: at(90000) });
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (!url.includes("/rpc/")) return json([startsSoon, open]);
        vi.setSystemTime(new Date(at(1.3))); // the count lookup took 1.3 s
        return json([]);
      }));

      const events = (await (await ask()).json()) as { slug: string }[];

      expect(events.map((event) => event.slug)).toEqual(["still-open"]);
    });

    it("drops a gathering whose sign-up deadline, earlier than its start, passed meanwhile", async () => {
      const closesSoon = listed({ id: "a", slug: "closes-soon", starts_at: at(86400), ends_at: at(90000), registration_closes_at: at(1) });
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (!url.includes("/rpc/")) return json([closesSoon]);
        vi.setSystemTime(new Date(at(1.3)));
        return json([]);
      }));

      expect(await (await ask()).json()).toEqual([]);
    });

    it("tells the page when each sign-up closes: the deadline, or the start when there is none or it is later", async () => {
      vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("/rpc/") ? json([]) : json([
        listed({ id: "a", slug: "no-deadline", starts_at: at(3600), registration_closes_at: null }),
        listed({ id: "b", slug: "early-deadline", starts_at: at(3600), registration_closes_at: at(600) }),
        listed({ id: "c", slug: "late-deadline", starts_at: at(3600), registration_closes_at: at(7200) }),
      ]))));

      const events = (await (await ask()).json()) as { slug: string; closes_at: string }[];

      expect(Object.fromEntries(events.map((event) => [event.slug, event.closes_at]))).toEqual({
        "no-deadline": at(3600),
        "early-deadline": at(600),
        "late-deadline": at(3600),
      });
      const [eventsUrl] = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls[0];
      expect(new URL(eventsUrl).searchParams.get("select")).toContain("registration_closes_at");
    });

    it.each([
      [20, "public, max-age=20, s-maxage=20"],
      [59.9, "public, max-age=59, s-maxage=59"],
      [600, "public, max-age=60, s-maxage=60"],
      [0.4, "no-store"],
    ])("never lets a cache keep the list past the next closing (%s s away)", async (seconds, cacheControl) => {
      vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("/rpc/") ? json([]) : json([
        listed({ id: "a", slug: "next", starts_at: at(seconds) }),
        listed({ id: "b", slug: "later", starts_at: at(86400) }),
      ]))));

      expect((await ask()).headers.get("cache-control")).toBe(cacheControl);
    });

    it("caches an empty list for the usual minute", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => json([])));

      expect((await ask()).headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");
    });
  });

  it("does not accept writes on the public map endpoint", async () => {
    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/api/public-events", { method: "POST" }),
      {
        ASSETS: { fetch: async () => new Response("should not serve assets") },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  it("starts LINE OAuth from the uncached authorize path", async () => {
    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/auth/line/authorize?redirect=%2Fevents%2Fdemo"),
      {
        ASSETS: { fetch: async () => new Response("should not serve assets") },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/auth/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("https://access.line.me/oauth2/v2.1/authorize");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("returns the authorize URL as JSON for a same-origin POST client", async () => {
    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/auth/line/authorize", {
        method: "POST",
        body: new URLSearchParams({ redirect: "/events/demo" }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      {
        ASSETS: { fetch: async () => new Response("should not serve assets") },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/auth/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect((await response.json()).location).toContain("https://access.line.me/oauth2/v2.1/authorize");
  });

  it("handles the uncached LINE callback path", async () => {
    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/line/callback?code=dummy&state=dummy"),
      {
        ASSETS: { fetch: async () => new Response("should not serve assets") },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/app/auth?line_error=state_mismatch");
  });

  it("serves the SPA shell from the Worker without Pages fallback caching", async () => {
    const requestedPaths: string[] = [];
    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/auth"),
      {
        ASSETS: {
          fetch: async (request: Request) => {
            const path = new URL(request.url).pathname;
            requestedPaths.push(path);
            return path === "/" ? new Response("index body") : new Response("missing", { status: 404 });
          },
        },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("index body");
    expect(requestedPaths).toEqual(["/auth", "/"]);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("preserves the asset response while adding strict browser headers", async () => {
    const response = await worker.fetch(
      new Request("https://gather.wedopr.com/app/"),
      {
        ASSETS: {
          fetch: async () => new Response("asset body", {
            status: 201,
            headers: { "X-Asset": "preserved" },
          }),
        },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/auth/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(response.status).toBe(201);
    expect(await response.text()).toBe("asset body");
    expect(response.headers.get("X-Asset")).toBe("preserved");
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "default-src 'self'; connect-src 'self' https://anklbpkyesdmsubyfcna.supabase.co; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Permissions-Policy")).toBe("geolocation=(), camera=(), microphone=()");
  });

  it("strips the /app path prefix before asking ASSETS for a file", async () => {
    let requestedPath: string | undefined;
    await worker.fetch(
      new Request("https://gather.wedopr.com/app/assets/index-abc123.js"),
      {
        ASSETS: {
          fetch: async (req: Request) => {
            requestedPath = new URL(req.url).pathname;
            return new Response("js body");
          },
        },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/auth/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(requestedPath).toBe("/assets/index-abc123.js");
  });

  it("maps the bare /app root to / for ASSETS", async () => {
    let requestedPath: string | undefined;
    await worker.fetch(
      new Request("https://gather.wedopr.com/app"),
      {
        ASSETS: {
          fetch: async (req: Request) => {
            requestedPath = new URL(req.url).pathname;
            return new Response("index body");
          },
        },
        SUPABASE_URL: "https://project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
        LINE_CHANNEL_ID: "test-channel-id",
        LINE_CHANNEL_SECRET: "test-channel-secret",
        LINE_CALLBACK_URL: "https://gather.wedopr.com/app/auth/line/callback",
        APP_BASE_URL: "https://gather.wedopr.com/app",
      },
    );

    expect(requestedPath).toBe("/");
  });
});
