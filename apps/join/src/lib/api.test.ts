import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
const tables: Record<string, { data: unknown; error: unknown }> = {};

/** A query builder that ignores its filters and resolves to the table's canned reply. */
function query(table: string) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "is", "order"]) builder[method] = () => builder;
  builder.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(tables[table] ?? { data: [], error: null }).then(resolve, reject);
  return builder;
}

vi.mock("./supabase", () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpc(...args) as unknown,
    from: (table: string) => query(table),
    auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: "u1" } } } }) },
  },
}));

const { getHeadcounts, getMyGatherings, wasRefused } = await import("./api");

const ids = (count: number) => Array.from({ length: count }, (_, index) => `e${index}`);
const event = (id: string, startsAt: string) => ({ id, starts_at: startsAt, ends_at: startsAt, status: "published" });

beforeEach(() => {
  rpc.mockReset();
  for (const key of Object.keys(tables)) delete tables[key];
  // Like the database: one row per id, and nothing at all above 100 ids.
  rpc.mockImplementation((_name: string, { p_event_ids }: { p_event_ids: string[] }) =>
    Promise.resolve({
      data: p_event_ids.length > 100 ? [] : p_event_ids.map((id) => ({ event_id: id, going: 1, waitlisted: 0, held: 2 })),
      error: null,
    }),
  );
});

describe("getHeadcounts", () => {
  it.each([
    [0, 0],
    [1, 1],
    [99, 1],
    [100, 1],
    [101, 2],
    [200, 2],
    [201, 3],
  ])("counts %i gatherings in %i calls of at most 100 ids", async (count, calls) => {
    const counts = await getHeadcounts(ids(count));

    expect(counts.size).toBe(count);
    expect(rpc).toHaveBeenCalledTimes(calls);
    const sent = rpc.mock.calls.map(([, args]) => (args as { p_event_ids: string[] }).p_event_ids);
    expect(sent.every((batch) => batch.length >= 1 && batch.length <= 100)).toBe(true);
    expect([...sent.flat()].sort()).toEqual([...ids(count)].sort());
  });

  it("asks for each gathering once however often it is listed", async () => {
    const counts = await getHeadcounts([...ids(60), ...ids(60)]);

    expect(counts.size).toBe(60);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect((rpc.mock.calls[0][1] as { p_event_ids: string[] }).p_event_ids).toHaveLength(60);
  });

  it("keeps the batches that worked when another fails or returns nonsense", async () => {
    rpc
      .mockResolvedValueOnce({ data: null, error: { code: "57014", message: "timeout" } })
      .mockResolvedValueOnce({ data: { message: "not a list" }, error: null });

    const counts = await getHeadcounts(ids(250));

    expect(rpc).toHaveBeenCalledTimes(3);
    expect(counts.size).toBe(50);
    // Unknown is absent, never a made-up zero.
    expect(counts.get("e0")).toBeUndefined();
    expect(counts.get("e249")).toEqual({ going: 1, waitlisted: 0, held: 2 });
  });

  it("reports held as unknown against a database that does not return it", async () => {
    rpc.mockResolvedValueOnce({ data: [{ event_id: "e0", going: 3, waitlisted: 1 }], error: null });

    expect((await getHeadcounts(["e0"])).get("e0")).toEqual({ going: 3, waitlisted: 1, held: null });
  });
});

describe("getMyGatherings", () => {
  const registration = (id: string, events: unknown) => ({ id, event_id: id, user_id: "u1", status: "confirmed", events });

  it("lists nothing, and does not fail, when the only registration's gathering is hidden", async () => {
    tables.registrations = { data: [registration("secret", null)], error: null };

    const mine = await getMyGatherings();

    expect(mine.attending).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("keeps the visible gatherings, in date order, and never asks about the hidden one", async () => {
    tables.registrations = {
      data: [
        registration("later", event("later", "2027-02-01T10:00:00Z")),
        registration("secret", null),
        registration("sooner", event("sooner", "2027-01-01T10:00:00Z")),
      ],
      error: null,
    };

    const mine = await getMyGatherings();

    expect(mine.attending.map((row) => row.id)).toEqual(["sooner", "later"]);
    expect((rpc.mock.calls[0][1] as { p_event_ids: string[] }).p_event_ids).toEqual(["sooner", "later"]);
  });
});

describe("wasRefused", () => {
  it("is true only when the server answered with an error code", () => {
    expect(wasRefused({ code: "42501", message: "denied" })).toBe(true);
    expect(wasRefused({ code: "PGRST116", message: "no rows" })).toBe(true);
    // supabase-js reports a dropped connection with an empty code.
    expect(wasRefused({ code: "", message: "TypeError: Failed to fetch" })).toBe(false);
    expect(wasRefused({ message: "upstream unavailable" })).toBe(false);
    expect(wasRefused(new TypeError("Failed to fetch"))).toBe(false);
    expect(wasRefused(null)).toBe(false);
  });
});
