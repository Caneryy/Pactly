/**
 * Issue #359: choosing who a client books with.
 *
 * The URL carries the choice as `?staff=<id>`; no param (or "any") means "any
 * available", which the backend assigns atomically.
 */
import type { PublicStaff } from "../api/types";

export const ANY_STAFF = "any";

/** A `?staff=` value that names one of the shop's members, else "any". */
export function resolveStaffChoice(requested: string | null, staff: readonly PublicStaff[] | undefined): string {
  if (!requested || requested === ANY_STAFF || !staff) return ANY_STAFF;
  return staff.some((member) => member.id === requested) ? requested : ANY_STAFF;
}

/** The starts to show for a choice: the member's own, or every offered start. */
export function slotsForChoice(allSlots: readonly number[], staff: readonly PublicStaff[] | undefined, choice: string): number[] {
  if (choice === ANY_STAFF || !staff) return [...allSlots];
  return [...(staff.find((member) => member.id === choice)?.slots ?? [])];
}

/** `&staff=<id>` for a booking link, nothing for "any available". */
export function staffQuery(choice: string): string {
  return choice === ANY_STAFF ? "" : `&staff=${encodeURIComponent(choice)}`;
}

export interface WeeklyHours {
  /** 0 = Sunday ... 6 = Saturday, in the browser's local time like the shop's own grid. */
  days: readonly number[];
  /** "HH:MM", on a quarter hour. */
  from: string;
  to: string;
  sessionMinutes: number;
  /** How many days ahead to fill. */
  daysAhead: number;
}

function toMinutes(text: string): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(text);
  if (!match) return undefined;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return Number(match[1]) < 24 && Number(match[2]) % 15 === 0 ? minutes : undefined;
}

/** Turns "Mon-Fri 09:00-17:00" into session-sized start times for the next
 * `daysAhead` days. Back to back: the shop's buffer is applied on offering. */
export function weeklyHoursToSlots(hours: WeeklyHours, now: number = Math.floor(Date.now() / 1000)): number[] {
  const from = toMinutes(hours.from);
  const to = toMinutes(hours.to);
  if (from === undefined || to === undefined || to <= from || hours.sessionMinutes < 15) return [];
  const slots: number[] = [];
  const today = new Date(now * 1000);
  today.setHours(0, 0, 0, 0);
  for (let day = 0; day < hours.daysAhead; day += 1) {
    const date = new Date(today);
    date.setDate(date.getDate() + day);
    if (!hours.days.includes(date.getDay())) continue;
    for (let minutes = from; minutes + hours.sessionMinutes <= to; minutes += hours.sessionMinutes) {
      const start = new Date(date);
      start.setMinutes(minutes);
      const startsAt = Math.floor(start.getTime() / 1000);
      if (startsAt > now) slots.push(startsAt);
    }
  }
  return slots;
}
