import { describe, expect, it } from "vitest";
import { countHeld, countSeats, seatState } from "./event-state";
import type { RegistrationRow, RegistrationStatus } from "./types";

const event = {
  status: "published" as const,
  starts_at: "2026-08-10T10:30:00.000Z",
  ends_at: "2026-08-10T13:30:00.000Z",
  registration_opens_at: null,
  registration_closes_at: null,
  capacity: 2,
  invite_reserved_seats: null,
  invite_pool_released_at: null,
};
const before = new Date("2026-08-01T00:00:00.000Z");

function registration(status: RegistrationStatus, seats = 1, offerExpiresAt: string | null = null): RegistrationRow {
  return {
    id: "r1",
    event_id: "e1",
    user_id: "u1",
    status,
    seats,
    payment_declared_at: null,
    offer_expires_at: offerExpiresAt,
    display_name_snapshot: null,
    manual_display_name: null,
    manual_contact: null,
  };
}

describe("seatState", () => {
  it("is open with room, and open-but-full once capacity is reached", () => {
    expect(seatState(event, null, 1, before)).toEqual({ kind: "open", full: false });
    expect(seatState(event, null, 2, before)).toEqual({ kind: "open", full: true });
    expect(seatState({ ...event, capacity: null }, null, 99, before)).toEqual({ kind: "open", full: false });
  });

  it("does not guess when it cannot know how a sign-up would be seated", () => {
    // Held seats hidden from this visitor.
    expect(seatState(event, null, null, before)).toEqual({ kind: "open", full: null });
    // A reserved invite pool: the answer depends on being an invitee.
    const pooled = { ...event, invite_reserved_seats: 1 };
    expect(seatState(pooled, null, 0, before)).toEqual({ kind: "open", full: null });
    expect(seatState(pooled, null, 2, before)).toEqual({ kind: "open", full: null });
    // Once the pool is released the whole capacity is one pool again.
    const released = { ...pooled, invite_pool_released_at: "2026-08-05T00:00:00.000Z" };
    expect(seatState(released, null, 2, before)).toEqual({ kind: "open", full: true });
    // No capacity means never full, whatever else is unknown.
    expect(seatState({ ...pooled, capacity: null, invite_reserved_seats: null }, null, null, before)).toEqual({ kind: "open", full: false });
  });

  it("counts offered and host-pending seats against capacity, as the database does", () => {
    const rows = [registration("confirmed"), registration("offered"), registration("pending_organizer_confirmation"), registration("waitlisted"), registration("cancelled")];
    expect(countHeld(rows, before)).toBe(3);
    expect(seatState({ ...event, capacity: 3 }, null, countHeld(rows, before), before)).toEqual({ kind: "open", full: true });
  });

  it("does not count an offer that has run out, unless someone is waiting for its seat", () => {
    const lapsed = registration("offered", 1, "2026-07-31T23:00:00.000Z");
    const live = registration("offered", 1, "2026-08-01T01:00:00.000Z");
    const three = { ...event, capacity: 3 };

    // 2 confirmed + 1 run-out offer, nobody waiting: the next sign-up gets the seat.
    const free = [registration("confirmed"), registration("confirmed"), lapsed];
    expect(countHeld(free, before)).toBe(2);
    expect(seatState(three, null, countHeld(free, before), before)).toEqual({ kind: "open", full: false });

    // Someone is waiting: the sweep hands them the seat, so it is still full.
    const queued = [...free, registration("waitlisted")];
    expect(countHeld(queued, before)).toBe(3);
    expect(seatState(three, null, countHeld(queued, before), before)).toEqual({ kind: "open", full: true });

    // Two run out, one waiting: one seat comes free.
    expect(countHeld([registration("confirmed"), lapsed, lapsed, registration("waitlisted")], before)).toBe(2);
    // An offer still running holds its seat; so does one expiring exactly now.
    expect(countHeld([registration("confirmed"), registration("confirmed"), live], before)).toBe(3);
    expect(countHeld([registration("offered", 1, before.toISOString())], before)).toBe(1);
  });

  it("closes at the start time and ends at the end time", () => {
    expect(seatState(event, null, 0, new Date(event.starts_at)).kind).toBe("closed");
    expect(seatState(event, null, 0, new Date(event.ends_at)).kind).toBe("ended");
  });

  it("respects an explicit registration window", () => {
    const windowed = {
      ...event,
      registration_opens_at: "2026-08-02T00:00:00.000Z",
      registration_closes_at: "2026-08-05T00:00:00.000Z",
    };
    expect(seatState(windowed, null, 0, before).kind).toBe("closed");
    expect(seatState(windowed, null, 0, new Date("2026-08-03T00:00:00.000Z")).kind).toBe("open");
    expect(seatState(windowed, null, 0, new Date("2026-08-05T00:00:00.000Z")).kind).toBe("closed");
  });

  it("is closed while unpublished and cancelled wins over everything", () => {
    expect(seatState({ ...event, status: "draft" }, null, 0, before).kind).toBe("closed");
    expect(seatState({ ...event, status: "cancelled" }, registration("confirmed"), 1, before).kind).toBe("cancelled");
  });

  it.each([
    ["confirmed", "going"],
    ["pending_organizer_confirmation", "awaiting_host"],
    ["waitlisted", "waitlisted"],
    ["offered", "offered"],
  ] as const)("maps my %s registration to %s", (status, kind) => {
    expect(seatState(event, registration(status), 1, before).kind).toBe(kind);
  });

  it.each(["cancelled", "declined", "expired", "offer_expired", "removed_by_organizer"] as const)(
    "lets me register again after %s",
    (status) => {
      expect(seatState(event, registration(status), 0, before).kind).toBe("open");
    },
  );

  it("keeps showing my seat after registration has closed", () => {
    expect(seatState(event, registration("confirmed"), 1, new Date(event.starts_at)).kind).toBe("going");
  });
});

describe("countSeats", () => {
  it("sums seats for one status", () => {
    const rows = [registration("confirmed", 2), registration("confirmed"), registration("waitlisted")];
    expect(countSeats(rows, "confirmed")).toBe(3);
    expect(countSeats(rows, "waitlisted")).toBe(1);
  });
});
