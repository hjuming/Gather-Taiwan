export type EventStatus =
  | "draft"
  | "published"
  | "cancellation_pending"
  | "cancelled"
  | "cancellation_exception";

export type FieldType = "short_text" | "long_text" | "single_choice" | "multiple_choice" | "boolean";

export type RegistrationStatus =
  | "offered"
  | "pending_organizer_confirmation"
  | "confirmed"
  | "waitlisted"
  | "offer_expired"
  | "expired"
  | "declined"
  | "cancelled"
  | "removed_by_organizer";

/** Statuses that still hold, or are queued for, a seat. */
export const ACTIVE_STATUSES: readonly RegistrationStatus[] = [
  "offered",
  "pending_organizer_confirmation",
  "confirmed",
  "waitlisted",
];

export interface EventRow {
  id: string;
  organizer_id: string;
  slug: string;
  title: string;
  description: string | null;
  status: EventStatus;
  visibility: "public" | "unlisted" | "private";
  confirmation_mode: "instant" | "organizer_confirmed";
  starts_at: string;
  ends_at: string;
  registration_opens_at: string | null;
  registration_closes_at: string | null;
  location_name: string | null;
  location_address: string | null;
  capacity: number | null;
  fee_amount: string;
  payment_instructions: string | null;
  invite_only: boolean;
  min_age: number | null;
  invite_reserved_seats: number | null;
  invite_pool_released_at: string | null;
}

export interface EventFieldRow {
  id: string;
  event_id: string;
  field_key: string;
  label: string;
  field_type: FieldType;
  is_required: boolean;
  options: string[] | null;
  position: number;
}

export interface RegistrationRow {
  id: string;
  event_id: string;
  user_id: string | null;
  status: RegistrationStatus;
  seats: number;
  payment_declared_at: string | null;
  offer_expires_at: string | null;
  display_name_snapshot: string | null;
  manual_display_name: string | null;
  manual_contact: string | null;
}

export interface Headcount {
  going: number;
  waitlisted: number;
  /** Seats the engine counts against capacity; null from a database that does not report it. */
  held: number | null;
}
