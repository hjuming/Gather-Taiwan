import { ACTIVE_STATUSES, type EventRow, type RegistrationRow } from "./types";

/**
 * What one visitor can do on a gathering page. Every combination of event
 * status, clock and registration status maps to exactly one of these.
 */
export type SeatState =
  | { kind: "cancelled" }
  | { kind: "ended" }
  | { kind: "going"; registration: RegistrationRow }
  | { kind: "awaiting_host"; registration: RegistrationRow }
  | { kind: "waitlisted"; registration: RegistrationRow }
  | { kind: "offered"; registration: RegistrationRow }
  | { kind: "open"; full: boolean }
  | { kind: "closed" };

type EventTiming = Pick<
  EventRow,
  "status" | "starts_at" | "ends_at" | "registration_opens_at" | "registration_closes_at" | "capacity"
>;

export function seatState(
  event: EventTiming,
  mine: RegistrationRow | null,
  going: number | null,
  now: Date,
): SeatState {
  if (event.status === "cancelled") return { kind: "cancelled" };
  if (now >= new Date(event.ends_at)) return { kind: "ended" };

  if (mine && ACTIVE_STATUSES.includes(mine.status)) {
    if (mine.status === "confirmed") return { kind: "going", registration: mine };
    if (mine.status === "waitlisted") return { kind: "waitlisted", registration: mine };
    if (mine.status === "offered") return { kind: "offered", registration: mine };
    return { kind: "awaiting_host", registration: mine };
  }

  // The database closes registration at the start time at the latest.
  const opens = event.registration_opens_at ? new Date(event.registration_opens_at) : null;
  const closes = new Date(event.registration_closes_at ?? event.starts_at);
  if (event.status !== "published" || (opens && now < opens) || now >= closes) return { kind: "closed" };

  return { kind: "open", full: event.capacity !== null && going !== null && going >= event.capacity };
}

export function countSeats(rows: RegistrationRow[], status: RegistrationRow["status"]): number {
  return rows.filter((row) => row.status === status).reduce((total, row) => total + row.seats, 0);
}
