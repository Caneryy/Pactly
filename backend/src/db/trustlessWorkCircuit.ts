/**
 * Persistence for the Trustless Work circuit breaker and the last
 * completed serverless reconcile. One singleton row is shared by every
 * process that opens the same database -- including the Vercel entry,
 * which starts a new process per request.
 */
import { eq, sql } from "drizzle-orm";

import type { Db } from "./client.js";
import { trustlessWorkCircuit } from "./schema.js";

export const CIRCUIT_ROW_ID = "trustless-work";

export const CIRCUIT_STATES = ["closed", "open", "half-open"] as const;
export type CircuitState = (typeof CIRCUIT_STATES)[number];

export interface CircuitRecord {
  state: CircuitState;
  consecutiveFailures: number;
  /** UTC epoch milliseconds when the breaker last opened, or `null` while closed. */
  openedAtMs: number | null;
  probeInFlight: boolean;
  /** UTC epoch milliseconds of the last completed serverless reconcile. */
  lastReconcileAtMs: number | null;
}

const CLOSED: CircuitRecord = {
  state: "closed",
  consecutiveFailures: 0,
  openedAtMs: null,
  probeInFlight: false,
  lastReconcileAtMs: null,
};

function isCircuitState(value: string): value is CircuitState {
  return (CIRCUIT_STATES as readonly string[]).includes(value);
}

function parseRecord(row: typeof trustlessWorkCircuit.$inferSelect): CircuitRecord | undefined {
  if (!isCircuitState(row.state)) return undefined;
  if (!Number.isInteger(row.consecutiveFailures) || row.consecutiveFailures < 0) return undefined;
  if (row.openedAtMs !== null && (!Number.isInteger(row.openedAtMs) || row.openedAtMs < 0)) return undefined;
  if (row.probeInFlight !== 0 && row.probeInFlight !== 1) return undefined;
  if (row.lastReconcileAtMs !== null && (!Number.isInteger(row.lastReconcileAtMs) || row.lastReconcileAtMs < 0)) {
    return undefined;
  }
  return {
    state: row.state,
    consecutiveFailures: row.consecutiveFailures,
    openedAtMs: row.openedAtMs,
    probeInFlight: row.probeInFlight === 1,
    lastReconcileAtMs: row.lastReconcileAtMs,
  };
}

async function readRow(db: Db): Promise<typeof trustlessWorkCircuit.$inferSelect | undefined> {
  const rows = await db.select().from(trustlessWorkCircuit).where(eq(trustlessWorkCircuit.id, CIRCUIT_ROW_ID)).limit(1);
  return rows[0];
}

async function writeRecord(db: Db, record: CircuitRecord): Promise<void> {
  await db
    .insert(trustlessWorkCircuit)
    .values({
      id: CIRCUIT_ROW_ID,
      state: record.state,
      consecutiveFailures: record.consecutiveFailures,
      openedAtMs: record.openedAtMs,
      probeInFlight: record.probeInFlight ? 1 : 0,
      lastReconcileAtMs: record.lastReconcileAtMs,
    })
    .onConflictDoUpdate({
      target: trustlessWorkCircuit.id,
      set: {
        state: record.state,
        consecutiveFailures: record.consecutiveFailures,
        openedAtMs: record.openedAtMs,
        probeInFlight: record.probeInFlight ? 1 : 0,
        lastReconcileAtMs: record.lastReconcileAtMs,
      },
    });
}

/**
 * Loads the breaker row. A missing row is treated as closed. A corrupt
 * row is rewritten to closed so a bad write cannot keep bookings failing
 * forever.
 */
export async function loadCircuitRecord(db: Db, log: (message: string) => void = () => undefined): Promise<CircuitRecord> {
  const row = await readRow(db);
  if (!row) return { ...CLOSED };
  const parsed = parseRecord(row);
  if (!parsed) {
    log("[trustless-work-circuit] breaker row is corrupt; resetting to closed");
    await writeRecord(db, { ...CLOSED, lastReconcileAtMs: row.lastReconcileAtMs ?? null });
    return { ...CLOSED, lastReconcileAtMs: Number.isInteger(row.lastReconcileAtMs) ? row.lastReconcileAtMs : null };
  }
  return parsed;
}

export async function saveCircuitRecord(db: Db, record: CircuitRecord): Promise<void> {
  await writeRecord(db, record);
}

/**
 * Claims the single half-open probe. Returns `true` only for the caller
 * that won the claim; concurrent callers see `false` and fail fast.
 */
export async function claimCircuitProbe(db: Db): Promise<boolean> {
  await loadCircuitRecord(db);
  const result = db.run(sql`
    UPDATE trustless_work_circuit
    SET probe_in_flight = 1
    WHERE id = ${CIRCUIT_ROW_ID}
      AND state = 'half-open'
      AND probe_in_flight = 0
  `);
  return result.changes > 0;
}

export async function recordReconcileCompleted(db: Db, atMs: number): Promise<void> {
  const current = await loadCircuitRecord(db);
  await saveCircuitRecord(db, { ...current, lastReconcileAtMs: atMs });
}
