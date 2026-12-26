/**
 * Issue #277: applies a streamed booking event to cached query data. Pure so
 * the cache update is unit-tested without a browser EventSource.
 */
export interface BookingStreamEvent {
  bookingId: string;
  type: string;
  escrowState?: string | null;
  lifecycleAction?: string;
  holdState?: string;
  anchorStatus?: string;
  balanceState?: string;
}

interface Identified {
  id?: string;
  bookingId?: string;
  escrowState?: string | null;
  balanceState?: string;
  lifecycleAction?: string;
  pendingAction?: string | null;
  holdExpiresAt?: number | null;
  holdReleasedReason?: string | null;
}

function patchItem<T extends Identified>(item: T, event: BookingStreamEvent): T {
  if (item.id !== event.bookingId && item.bookingId !== event.bookingId) return item;
  const next: Identified = { ...item };
  if (event.escrowState !== undefined) {
    next.escrowState = event.escrowState;
    if (event.escrowState === "released" || event.escrowState === "refunded" || event.escrowState === "disputed") {
      next.pendingAction = null;
    }
  }
  if (event.balanceState !== undefined) next.balanceState = event.balanceState;
  if (event.lifecycleAction !== undefined && "lifecycle" in item) {
    (next as Record<string, unknown>).lifecycle = {
      ...((item as Record<string, unknown>).lifecycle as Record<string, unknown> | undefined),
      action: event.lifecycleAction,
    };
  }
  if (event.holdState === "released" || event.holdState === "cancelled" || event.holdState === "expired") {
    next.holdExpiresAt = 0;
  }
  return next as T;
}

/** Applies an event to one booking view, a `{ bookings: [] }` list response,
 * or any array of booking items. Unknown shapes are returned unchanged. */
export function applyBookingStreamEvent<T>(data: T, event: BookingStreamEvent): T {
  if (data === null || data === undefined || typeof data !== "object") return data;
  if (Array.isArray(data)) {
    return data.map((item) => patchItem(item as Identified, event)) as T;
  }
  const record = data as Record<string, unknown>;
  if (Array.isArray(record.bookings)) {
    return { ...record, bookings: record.bookings.map((item) => patchItem(item as Identified, event)) } as T;
  }
  if ("id" in record || "bookingId" in record) {
    return patchItem(record as Identified, event) as T;
  }
  return data;
}
