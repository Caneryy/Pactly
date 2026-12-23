/**
 * Keeps open native bookings' contract entries, and the contract instance,
 * from being archived. Reads are ledger-entry lookups, never events.
 * Extension is the contract's permissionless `extend_booking_ttl` entry,
 * paid by the operations account. An archived entry is restored before
 * that call. One booking's failure does not stop the tick.
 */
import { listOpenNativeBookings, recordTtlObservationSync } from "../db/bookings.js";
import type { Db } from "../db/client.js";

export interface LedgerEntryObservation {
  /** Ledger sequence the entry stays live until. Absent when the RPC
   * returned no entry for a key that should exist. */
  liveUntilLedger?: number;
  archived: boolean;
}

export type ReadLedgerEntries = (
  bookingIds: string[],
) => Promise<{ latestLedger: number; instance: LedgerEntryObservation; bookings: Map<string, LedgerEntryObservation> }>;

export interface TtlKeeperDeps {
  db: Db;
  readEntries: ReadLedgerEntries;
  restoreEntry: (bookingId: string | "instance") => Promise<void>;
  extendBooking: (bookingId: string) => Promise<string>;
  extendInstance: () => Promise<string>;
  marginLedgers: number;
  batchSize: number;
  ceiling: number;
  nowMs?: () => number;
  log?: (message: string) => void;
}

export interface TtlKeeperResult {
  examined: number;
  extended: number;
  restored: number;
  failed: number;
  skipped: number;
}

interface BackoffState {
  failures: number;
  nextAttemptMs: number;
}

const backoff = new Map<string, BackoffState>();

function defaultLog(message: string): void {
  console.error(message);
}

function backoffDelayMs(failures: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, failures - 1));
}

function needsExtension(observation: LedgerEntryObservation, latestLedger: number, margin: number): boolean {
  if (observation.archived || observation.liveUntilLedger === undefined) return true;
  return observation.liveUntilLedger - latestLedger <= margin;
}

/** One keeper pass. Callers that have not selected the native adapter, or
 * that have no operations account, skip this and log once. */
export async function runTtlKeeperOnce(deps: TtlKeeperDeps): Promise<TtlKeeperResult> {
  const log = deps.log ?? defaultLog;
  const nowMs = deps.nowMs ?? Date.now;
  const result: TtlKeeperResult = { examined: 0, extended: 0, restored: 0, failed: 0, skipped: 0 };

  const open = await listOpenNativeBookings(deps.db, deps.ceiling);
  const ids = open.map((booking) => booking.id);

  let latestLedger = 0;
  let instance: LedgerEntryObservation = { archived: true };
  const observations = new Map<string, LedgerEntryObservation>();

  for (let offset = 0; offset < Math.max(ids.length, 1); offset += deps.batchSize) {
    const batch = ids.slice(offset, offset + deps.batchSize);
    const page = await deps.readEntries(batch);
    latestLedger = page.latestLedger;
    instance = page.instance;
    for (const [bookingId, observation] of page.bookings) observations.set(bookingId, observation);
    if (ids.length === 0) break;
  }

  try {
    if (needsExtension(instance, latestLedger, deps.marginLedgers)) {
      if (instance.archived || instance.liveUntilLedger === undefined) {
        await deps.restoreEntry("instance");
        result.restored += 1;
      }
      await deps.extendInstance();
      result.extended += 1;
    }
  } catch (error) {
    result.failed += 1;
    const reason = error instanceof Error ? error.message : String(error);
    log(`[ttl-keeper] instance extension failed: ${reason}`);
  }

  for (const booking of open) {
    result.examined += 1;
    const state = backoff.get(booking.id);
    if (state && state.nextAttemptMs > nowMs()) {
      result.skipped += 1;
      continue;
    }

    const observation = observations.get(booking.id) ?? { archived: true };
    recordTtlObservationSync(deps.db, booking.id, {
      liveUntil: observation.liveUntilLedger ?? null,
      archived: observation.archived || observation.liveUntilLedger === undefined,
    });

    if (!needsExtension(observation, latestLedger, deps.marginLedgers)) {
      backoff.delete(booking.id);
      continue;
    }

    try {
      if (observation.archived || observation.liveUntilLedger === undefined || observation.liveUntilLedger <= latestLedger) {
        await deps.restoreEntry(booking.id);
        result.restored += 1;
      }
      const hash = await deps.extendBooking(booking.id);
      recordTtlObservationSync(deps.db, booking.id, {
        liveUntil: observation.liveUntilLedger ?? null,
        archived: false,
        extendTxHash: hash,
      });
      result.extended += 1;
      backoff.delete(booking.id);
    } catch (error) {
      result.failed += 1;
      const failures = (state?.failures ?? 0) + 1;
      backoff.set(booking.id, { failures, nextAttemptMs: nowMs() + backoffDelayMs(failures) });
      const reason = error instanceof Error ? error.message : String(error);
      log(`[ttl-keeper] booking ${booking.id} failed: ${reason}`);
    }
  }

  return result;
}

/** Test seam: drop in-memory backoff between cases. */
export function resetTtlKeeperBackoff(): void {
  backoff.clear();
}
