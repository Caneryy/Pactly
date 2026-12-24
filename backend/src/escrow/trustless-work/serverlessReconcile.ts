/**
 * Decides whether the Vercel entry should run a Trustless Work reconcile
 * for this request. Extracted so a unit test can drive the same rule
 * `api/index.ts` uses, without booting the serverless handler.
 */
import { config } from "../../config.js";
import {
  bindTrustlessWorkCircuit,
  isTrustlessWorkCircuitBlocking,
  readLastReconcileAtMs,
} from "./circuit.js";
import type { Db } from "../../db/client.js";

export type ServerlessReconcileReason =
  | "run"
  | "not-booking-path"
  | "no-booking"
  | "breaker-open"
  | "min-interval";

export interface ServerlessReconcileDecision {
  runHoldExpiry: boolean;
  runReconcile: boolean;
  bookingId?: string;
  reason: ServerlessReconcileReason;
}

/** Booking id named in `/api/bookings/:id/...` or `/bookings/:id/...`. */
export function bookingIdFromApiPath(pathname: string): string | undefined {
  const match = /(?:^|\/)bookings\/([^/]+)/.exec(pathname);
  const id = match?.[1];
  if (!id) return undefined;
  return id;
}

export async function decideServerlessReconcile(
  db: Db,
  pathname: string,
  nowMs: number = Date.now(),
): Promise<ServerlessReconcileDecision> {
  bindTrustlessWorkCircuit(db);
  const bookingPath = pathname.includes("/bookings") || pathname === "/api/health" || pathname === "/health";
  if (!bookingPath) {
    return { runHoldExpiry: false, runReconcile: false, reason: "not-booking-path" };
  }

  const bookingId = bookingIdFromApiPath(pathname);
  if (!bookingId) {
    return { runHoldExpiry: true, runReconcile: false, reason: "no-booking" };
  }

  if (await isTrustlessWorkCircuitBlocking()) {
    return { runHoldExpiry: true, runReconcile: false, bookingId, reason: "breaker-open" };
  }

  const last = await readLastReconcileAtMs();
  if (last !== null && nowMs - last < config.trustlessWorkReconcileMinIntervalMs) {
    return { runHoldExpiry: true, runReconcile: false, bookingId, reason: "min-interval" };
  }

  return { runHoldExpiry: true, runReconcile: true, bookingId, reason: "run" };
}
