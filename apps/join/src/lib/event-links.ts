import { formatFee, formatWhen } from "./format";
import type { EventRow } from "./types";

type Place = Pick<EventRow, "location_name" | "location_address">;

export function getGoogleMapsSearchUrl(place: Place): string | null {
  const query = [place.location_name?.trim(), place.location_address?.trim()].filter(Boolean).join(" ");
  return query ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}` : null;
}

export function getEventShareUrl(slug: string): string {
  return new URL(`/app/e/${encodeURIComponent(slug)}`, window.location.origin).toString();
}

/** Plain-text invitation for chat apps; the link is always the last line. */
export function getEventShareText(
  event: Pick<EventRow, "title" | "starts_at" | "ends_at" | "fee_amount" | "capacity"> & Place,
  url: string,
): string {
  const place = [event.location_name?.trim(), event.location_address?.trim()].filter(Boolean).join("　");
  const fee = formatFee(event.fee_amount);
  const lines = [event.title, `時間：${formatWhen(event.starts_at, event.ends_at)}`];
  if (place) lines.push(`地點：${place}`);
  if (fee) lines.push(`費用：${fee}`);
  if (event.capacity) lines.push(`名額：${event.capacity} 人`);
  lines.push("", url);
  return lines.join("\n");
}

export async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const input = document.createElement("textarea");
  input.value = value;
  input.setAttribute("readonly", "true");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  if (!copied) throw new Error("copy_failed");
}
