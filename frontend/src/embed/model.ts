/**
 * Issue #360: the embeddable widget's pure logic (grouping, links, messages).
 * Kept free of React and the DOM so the widget bundle stays small and this is
 * testable on its own.
 */
export interface WidgetSlot {
  startsAt: number;
  label: string;
}

export interface WidgetDay {
  /** e.g. "Mon 4 Jan" */
  label: string;
  slots: WidgetSlot[];
}

function formatter(timeZone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone, ...options });
  } catch {
    return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options });
  }
}

/** The next open times grouped by the shop's own calendar day: at most
 * `maxDays` days and `maxPerDay` times a day. */
export function groupSlots(slots: number[], timeZone: string, maxDays = 3, maxPerDay = 6): WidgetDay[] {
  const dayKey = formatter(timeZone, { year: "numeric", month: "2-digit", day: "2-digit" });
  const dayLabel = formatter(timeZone, { weekday: "short", day: "numeric", month: "short" });
  const time = formatter(timeZone, { hour: "2-digit", minute: "2-digit", hour12: false });
  const days = new Map<string, WidgetDay>();
  for (const startsAt of [...slots].sort((a, b) => a - b)) {
    const date = new Date(startsAt * 1000);
    const key = dayKey.format(date);
    let day = days.get(key);
    if (!day) {
      if (days.size >= maxDays) continue;
      day = { label: dayLabel.format(date), slots: [] };
      days.set(key, day);
    }
    if (day.slots.length < maxPerDay) day.slots.push({ startsAt, label: time.format(date) });
  }
  return [...days.values()];
}

/** The normal booking page, with the chosen slot preselected (same shape the
 * discovery card links to). Opened top-level, never inside the frame. */
export function bookingUrl(siteOrigin: string, providerId: string, startsAt: number): string {
  return `${siteOrigin}/book/${encodeURIComponent(providerId)}?slot=${startsAt}`;
}

export function providerIdFromPath(pathname: string): string | undefined {
  const match = /^\/embed\/([^/]+)\/?$/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

export type WidgetEvent =
  | { source: "pactly-embed"; version: 1; type: "ready" }
  | { source: "pactly-embed"; version: 1; type: "height"; height: number }
  | { source: "pactly-embed"; version: 1; type: "slot-chosen"; providerId: string; startsAt: number };

export function readyEvent(): WidgetEvent {
  return { source: "pactly-embed", version: 1, type: "ready" };
}
export function heightEvent(height: number): WidgetEvent {
  return { source: "pactly-embed", version: 1, type: "height", height: Math.max(0, Math.ceil(height)) };
}
export function slotChosenEvent(providerId: string, startsAt: number): WidgetEvent {
  return { source: "pactly-embed", version: 1, type: "slot-chosen", providerId, startsAt };
}

/** Where to post: the embedding page's own origin when the browser tells us
 * (`ancestorOrigins`, else the referrer); otherwise `*`. The events carry only
 * a height and a slot time, nothing private, and the widget never listens. */
export function parentTargetOrigin(ancestorOrigins: readonly string[] | undefined, referrer: string): string {
  const first = ancestorOrigins?.[0];
  if (first && first !== "null") return first;
  try {
    return referrer ? new URL(referrer).origin : "*";
  } catch {
    return "*";
  }
}

export interface WidgetProfile {
  displayName: string;
  timezone: string;
  slots: number[];
  bookingsPaused: boolean;
  isApproved?: boolean;
}

/** What the widget says when it has no slots to show, or null when it has. */
export function neutralMessage(profile: WidgetProfile | undefined, notFound: boolean): string | null {
  if (notFound || !profile || profile.isApproved === false) {
    return "This shop is not taking bookings through Pactly right now.";
  }
  if (profile.bookingsPaused) return `${profile.displayName} has paused new bookings for now.`;
  if (profile.slots.length === 0) return "No open times in the next few days.";
  return null;
}
