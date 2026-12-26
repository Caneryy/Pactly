import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { apiGet, apiPost } from "../client";
import type { AdminOperationsResponse } from "../types";
import { applyBookingStreamEvent, type BookingStreamEvent } from "../../lib/bookingStream";
import { getSession, type Session } from "../../wallet";

// ---------------------------------------------------------------------------
// Issue #277: session SSE subscription
// ---------------------------------------------------------------------------

let activeStream: { token: string; source: EventSource } | undefined;

function closeBookingStream(): void {
  if (activeStream) {
    activeStream.source.close();
    activeStream = undefined;
  }
}

/** Opens one EventSource per session token and patches the query cache from
 * each event. Polling stays in place as the fallback: when the stream cannot
 * open (e.g. a 503 on the serverless deployment) it closes and never retries. */
export function useBookingStreamSession(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const sync = (): void => {
      const session = getSession();
      if (!session) {
        closeBookingStream();
        return;
      }
      if (activeStream?.token === session.token) return;
      closeBookingStream();
      const source = new EventSource(`/api/me/stream?token=${encodeURIComponent(session.token)}`);
      activeStream = { token: session.token, source };
      source.onmessage = (message) => {
        try {
          const event = JSON.parse(message.data) as BookingStreamEvent;
          if (!event || typeof event.bookingId !== "string") return;
          for (const queryKey of [
            ["bookings"],
            ["me", "bookings"],
            ["me", "provider", "bookings"],
          ] as const) {
            queryClient.setQueriesData({ queryKey }, (old) => applyBookingStreamEvent(old, event));
          }
        } catch {
          // Ignore a malformed event; polling remains the fallback.
        }
      };
      source.onerror = () => {
        closeBookingStream();
      };
    };
    sync();
    window.addEventListener("pactly-session-change", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("pactly-session-change", sync);
      window.removeEventListener("storage", sync);
      closeBookingStream();
    };
  }, [queryClient]);
}

// ---------------------------------------------------------------------------
// Issue #280: admin operations
// ---------------------------------------------------------------------------

export function useAdminOperations(
  session: Session | undefined,
  filters: { cause?: string; shop?: string; page?: number; limit?: number } = {},
) {
  const params = new URLSearchParams();
  if (filters.cause) params.set("cause", filters.cause);
  if (filters.shop) params.set("shop", filters.shop);
  if (filters.page !== undefined) params.set("page", String(filters.page));
  if (filters.limit !== undefined) params.set("limit", String(filters.limit));
  const query = params.toString();
  return useQuery({
    queryKey: ["admin", "operations", session?.walletAddress, query],
    queryFn: () => apiGet<AdminOperationsResponse>(`/admin/operations${query ? `?${query}` : ""}`, session?.token),
    enabled: Boolean(session),
    retry: false,
  });
}

export function adminReconcileBooking(bookingId: string, session: Session, reason?: string): Promise<unknown> {
  return apiPost(`/admin/operations/bookings/${bookingId}/reconcile`, { reason }, session.token);
}

export function adminRecheckSubmission(bookingId: string, session: Session, reason?: string): Promise<unknown> {
  return apiPost(`/admin/operations/bookings/${bookingId}/recheck-submission`, { reason }, session.token);
}

export function adminReleaseHold(bookingId: string, session: Session, reason?: string): Promise<unknown> {
  return apiPost(`/admin/operations/bookings/${bookingId}/release-hold`, { reason }, session.token);
}

export function adminAcknowledgeAnomaly(anomalyId: string, session: Session, note: string): Promise<unknown> {
  return apiPost(`/admin/operations/anomalies/${anomalyId}/acknowledge`, { note }, session.token);
}
