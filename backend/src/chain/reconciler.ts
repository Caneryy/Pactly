/**
 * Native-contract reconciler. Reads each open native booking through the
 * contract's batch getter and, when the stored fields match the database,
 * applies the on-chain state through the same `processEvent` write the
 * event worker uses. A field mismatch is reported and left untouched.
 * The `(booking_id, event_type)` processed-events row is the shared
 * idempotency record, so a state learned from storage is not applied again
 * when the event arrives, and the reverse order is a duplicate.
 */
import {
  getBookingById,
  getReconcilableBookings,
  recordEscrowReconciledAtSync,
  type ReconcilableBooking,
} from "../db/bookings.js";
import type { Db } from "../db/client.js";
import type { EscrowState } from "../db/schema.js";
import { processEvent } from "./event-worker.js";
import type { EventName } from "./events.js";

export interface OnChainNativeBooking {
  client: string;
  professional: string;
  token: string;
  amount: string;
  cancelDeadline: number;
  state: "Locked" | "Released" | "Refunded" | "Disputed";
}

export type NativeReadStatus = "found" | "missing" | "archived" | "failed";

export interface NativeBookingRead {
  status: NativeReadStatus;
  booking?: OnChainNativeBooking;
  reason?: string;
}

/** Batch getter seam. One failed or archived id must not drop the others. */
export type ReadNativeBookings = (bookingIds: string[]) => Promise<Map<string, NativeBookingRead>>;

export interface NativeReconcilerDeps {
  db: Db;
  readBookings: ReadNativeBookings;
  /** When set, only this booking is reconciled (manual route). */
  bookingId?: string;
  /** Native bookings are those whose persisted contract id equals this. */
  nativeContractId: string;
  batchSize?: number;
  now?: number;
  log?: (message: string) => void;
}

export interface NativeReconcilerResult {
  applied: number;
  unchanged: number;
  anomalies: number;
  failed: number;
}

function defaultLog(message: string): void {
  console.error(message);
}

function eventTypeForState(state: OnChainNativeBooking["state"]): EventName {
  switch (state) {
    case "Locked":
      return "locked";
    case "Released":
      return "released";
    case "Refunded":
      return "refunded";
    case "Disputed":
      return "dispute_opened";
  }
}

function escrowStateForChain(state: OnChainNativeBooking["state"]): EscrowState {
  switch (state) {
    case "Locked":
      return "locked";
    case "Released":
      return "released";
    case "Refunded":
      return "refunded";
    case "Disputed":
      return "disputed";
  }
}

/** The contract's `get_bookings` refuses a larger batch (`MAX_GET_BOOKINGS`). */
const MAX_GET_BOOKINGS = 20;

function fieldMismatch(
  candidate: ReconcilableBooking,
  onChain: OnChainNativeBooking,
): string | undefined {
  const booking = candidate.booking;
  if (booking.clientWalletAddress !== onChain.client) return "client";
  if (candidate.providerAddress !== onChain.professional) return "professional";
  if (booking.tokenAddress !== onChain.token) return "token";
  if (booking.depositAmount !== onChain.amount) return "amount";
  if (booking.cancelDeadline !== onChain.cancelDeadline) return "deadline";
  return undefined;
}

async function candidatesFor(deps: NativeReconcilerDeps): Promise<ReconcilableBooking[]> {
  const all = await getReconcilableBookings(deps.db);
  const native = all.filter((candidate) => candidate.booking.escrowContractId === deps.nativeContractId);
  if (!deps.bookingId) return native;
  const one = native.find((candidate) => candidate.booking.id === deps.bookingId);
  if (one) return [one];
  const booking = await getBookingById(deps.db, deps.bookingId);
  if (!booking || booking.escrowContractId !== deps.nativeContractId) return [];
  const profile = all.find((candidate) => candidate.booking.id === deps.bookingId);
  if (profile) return [profile];
  // Terminal or otherwise absent from the periodic query: still allow a
  // manual read, but never invent a provider address.
  const { getBookingForReconciliation } = await import("../db/bookings.js");
  const reconcilable = await getBookingForReconciliation(deps.db, deps.bookingId);
  return reconcilable && reconcilable.booking.escrowContractId === deps.nativeContractId ? [reconcilable] : [];
}

export async function runNativeReconcilerOnce(deps: NativeReconcilerDeps): Promise<NativeReconcilerResult> {
  const log = deps.log ?? defaultLog;
  const batchSize = Math.min(deps.batchSize ?? MAX_GET_BOOKINGS, MAX_GET_BOOKINGS);
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const result: NativeReconcilerResult = { applied: 0, unchanged: 0, anomalies: 0, failed: 0 };
  const candidates = await candidatesFor(deps);

  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    let reads: Map<string, NativeBookingRead>;
    try {
      reads = await deps.readBookings(batch.map((candidate) => candidate.booking.id));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`[native-reconciler] batch read failed: ${reason}`);
      result.failed += batch.length;
      continue;
    }

    for (const candidate of batch) {
      const bookingId = candidate.booking.id;
      const read = reads.get(bookingId) ?? { status: "failed" as const, reason: "missing from batch result" };
      if (read.status === "failed" || read.status === "archived") {
        result.failed += 1;
        log(`[native-reconciler] booking ${bookingId} unreadable: ${read.reason ?? read.status}`);
        continue;
      }
      if (read.status === "missing" || !read.booking) {
        result.anomalies += 1;
        log(`[native-reconciler] anomaly: booking ${bookingId} is not known to the contract`);
        continue;
      }

      const mismatch = fieldMismatch(candidate, read.booking);
      if (mismatch) {
        result.anomalies += 1;
        log(`[native-reconciler] anomaly: booking ${bookingId} ${mismatch} does not match contract storage`);
        continue;
      }

      const next = escrowStateForChain(read.booking.state);
      const eventType = eventTypeForState(read.booking.state);
      const outcome = await processEvent(
        deps.db,
        {
          id: `storage:${bookingId}:${eventType}`,
          ledger: 0,
          bookingId,
          eventType,
          amount: read.booking.amount,
        },
        log,
      );
      recordEscrowReconciledAtSync(deps.db, bookingId, deps.nativeContractId, now);
      if (outcome === "applied") result.applied += 1;
      else result.unchanged += 1;
      if (candidate.booking.escrowState !== next && outcome !== "applied") {
        // A prior event already recorded this transition under a different
        // name (`cancelled` vs `refunded`). Leave the stored state alone.
        result.unchanged += 0;
      }
    }
  }

  return result;
}
