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
  /** `full`: true = a new sign-up is waitlisted, false = it gets a seat, null = cannot tell from here. */
  | { kind: "open"; full: boolean | null }
  | { kind: "closed" };

type EventTiming = Pick<
  EventRow,
  | "status"
  | "starts_at"
  | "ends_at"
  | "registration_opens_at"
  | "registration_closes_at"
  | "capacity"
  | "invite_reserved_seats"
  | "invite_pool_released_at"
>;

export function seatState(
  event: EventTiming,
  mine: RegistrationRow | null,
  held: number | null,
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

  return { kind: "open", full: isFull(event, held) };
}

/**
 * Mirrors register_for_event: a sign-up is waitlisted once the seats that
 * are offered, awaiting the host or confirmed reach the capacity. While an
 * invite pool is reserved the answer depends on whether the caller is an
 * invitee, which the page cannot know, so it does not guess.
 */
function isFull(event: EventTiming, held: number | null): boolean | null {
  if (event.capacity === null) return false;
  if (event.invite_reserved_seats !== null && event.invite_pool_released_at === null) return null;
  if (held === null) return null;
  return held >= event.capacity;
}

/**
 * Seats counted against capacity, from a full roster, as they will be once
 * the next sign-up has swept the event: an offer that has run out gives its
 * seat up, unless a waitlisted sign-up is there to take it. Same rule as
 * event_headcounts().held.
 */
export function countHeld(rows: RegistrationRow[], now: Date): number {
  const lapsed = rows
    .filter((row) => row.status === "offered" && row.offer_expires_at !== null && new Date(row.offer_expires_at) < now)
    .reduce((total, row) => total + row.seats, 0);
  const held = countSeats(rows, "offered") + countSeats(rows, "pending_organizer_confirmation") + countSeats(rows, "confirmed");
  return held - Math.max(0, lapsed - countSeats(rows, "waitlisted"));
}

export function countSeats(rows: RegistrationRow[], status: RegistrationRow["status"]): number {
  return rows.filter((row) => row.status === status).reduce((total, row) => total + row.seats, 0);
}
