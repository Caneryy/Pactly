/**
 * Resume bookkeeping for `chain/reindex.ts`. A single row (`id = 1`) records
 * how far a non-dry-run rebuild has got, so a second invocation continues
 * instead of starting over. Dry runs never touch this table.
 */
import { eq } from "drizzle-orm";

import type { Db } from "./client.js";
import { reindexProgress } from "./schema.js";

const SINGLETON_ID = 1;

export type ReindexPhase = "events" | "snapshot" | "done";

export interface ReindexProgressRow {
  startLedger: number;
  phase: ReindexPhase;
  cursor: string | null;
  lastBookingId: string | null;
  contractId: string;
  latestLedger: number;
  oldestLedger: number;
}

export async function getReindexProgress(db: Db): Promise<ReindexProgressRow | undefined> {
  const rows = await db.select().from(reindexProgress).where(eq(reindexProgress.id, SINGLETON_ID)).limit(1);
  const row = rows[0];
  if (!row) return undefined;
  return {
    startLedger: row.startLedger,
    phase: row.phase as ReindexPhase,
    cursor: row.cursor,
    lastBookingId: row.lastBookingId,
    contractId: row.contractId,
    latestLedger: row.latestLedger,
    oldestLedger: row.oldestLedger,
  };
}

export async function setReindexProgress(db: Db, values: ReindexProgressRow, now: number = Date.now()): Promise<void> {
  await db
    .insert(reindexProgress)
    .values({ id: SINGLETON_ID, ...values, updatedAt: now })
    .onConflictDoUpdate({
      target: reindexProgress.id,
      set: { ...values, updatedAt: now },
    });
}

export async function clearReindexProgress(db: Db): Promise<void> {
  await db.delete(reindexProgress).where(eq(reindexProgress.id, SINGLETON_ID));
}
