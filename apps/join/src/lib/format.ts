const TIME_ZONE = "Asia/Taipei";

const dateParts = new Intl.DateTimeFormat("zh-TW", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  weekday: "short",
});
const timeParts = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((item) => item.type === type)?.value ?? "";
}

function day(value: Date): string {
  const parts = dateParts.formatToParts(value);
  return `${part(parts, "year")}年${part(parts, "month")}月${part(parts, "day")}日 ${part(parts, "weekday")}`;
}

function time(value: Date): string {
  const parts = timeParts.formatToParts(value);
  return `${part(parts, "hour")}:${part(parts, "minute")}`;
}

/** "2027年1月2日 週六 18:30–21:30", always Taipei time on a 24-hour clock. */
export function formatWhen(startsAt: string, endsAt: string): string {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  const endLabel = day(start) === day(end) ? time(end) : `${day(end)} ${time(end)}`;
  return `${day(start)} ${time(start)}–${endLabel}`;
}

/** Today's date in Taipei as YYYY-MM-DD, plus the current hour there. */
export function taipeiNow(now = new Date()): { date: string; hour: number } {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return { date: shifted.toISOString().slice(0, 10), hour: shifted.getUTCHours() };
}

export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** This evening while it is still ahead in Taipei, otherwise tomorrow. */
export function defaultEventDate(now = new Date()): string {
  const { date, hour } = taipeiNow(now);
  return hour < 17 ? date : addDays(date, 1);
}

/** Taipei wall-clock date and HH:MM to an absolute ISO timestamp. */
export function taipeiToIso(date: string, time: string): string {
  return new Date(`${date}T${time}:00+08:00`).toISOString();
}

export function formatFee(feeAmount: string): string | null {
  const fee = Number(feeAmount);
  return fee > 0 ? `NT$ ${fee.toLocaleString("en-US")}` : null;
}

export function formatCount(going: number, capacity: number | null): string {
  return capacity ? `${going} / ${capacity}` : String(going);
}
