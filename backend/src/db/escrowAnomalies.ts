/**
 * Issue #248: the reconciler's persisted anomalies. One row per escrow and
 * kind, updated in place when the same anomaly repeats -- so a permanently
 * mismatched escrow stores a count and a timestamps instead of one log line
 * every 15 seconds. Recurrence clears `resolvedAt`; recovery (a pass that no
 * longer finds the anomaly) marks the row resolved with a timestamp, never
 * deletes it.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Db, DbOrTx } from "./client.js";
import type { EscrowAnomalyKind } from "../escrow/anomalyKinds.js";
import { escrowAnomalies, slotConflictReports } from "./schema.js";

export interface RecordAnomalyInput {
  bookingId: string | null;
  contractId: string;
  kind: EscrowAnomalyKind;
  reason: string;
  ledgerSeq?: string;
  /** UTC epoch milliseconds. */
  now: number;
}

export interface RecordAnomalyResult {
  /** `true` on first sight, or when the reason changed. */
  isNewOrChanged: boolean;
  occurrences: number;
}

/** Upserts one anomaly and returns whether it is worth a log line. */
export function recordEscrowAnomalySync(db: DbOrTx, input: RecordAnomalyInput): RecordAnomalyResult {
  const existing = db
    .select()
    .from(escrowAnomalies)
    .where(and(eq(escrowAnomalies.contractId, input.contractId), eq(escrowAnomalies.kind, input.kind)))
    .limit(1)
    .get() as (typeof escrowAnomalies.$inferSelect) | undefined;

  if (!existing) {
    db.insert(escrowAnomalies)
      .values({
        id: randomUUID(),
        bookingId: input.bookingId,
        contractId: input.contractId,
        kind: input.kind,
        reason: input.reason,
        ledgerSeq: input.ledgerSeq ?? null,
        occurrences: 1,
        firstSeenAt: input.now,
        lastSeenAt: input.now,
        resolvedAt: null,
      })
      .run();
    return { isNewOrChanged: true, occurrences: 1 };
  }

  const occurrences = existing.occurrences + 1;
  db.update(escrowAnomalies)
    .set({
      bookingId: input.bookingId ?? existing.bookingId,
      reason: input.reason,
      ledgerSeq: input.ledgerSeq ?? existing.ledgerSeq,
      occurrences,
      lastSeenAt: input.now,
      resolvedAt: null,
    })
    .where(eq(escrowAnomalies.id, existing.id))
    .run();
  return { isNewOrChanged: existing.reason !== input.reason || existing.resolvedAt !== null, occurrences };
}

/** Marks every open anomaly for this escrow resolved -- the escrow was
 * looked at and produced a definite, non-anomalous outcome. */
export function resolveEscrowAnomaliesSync(db: DbOrTx, contractId: string, now: number): number {
  const result = db
    .update(escrowAnomalies)
    .set({ resolvedAt: now })
    .where(and(eq(escrowAnomalies.contractId, contractId), isNull(escrowAnomalies.resolvedAt)))
    .run();
  return result.changes;
}

export type EscrowAnomalyRow = typeof escrowAnomalies.$inferSelect;

/** The open anomalies for one escrow -- the reconciler's own backoff input. */
export async function listOpenAnomaliesForContract(db: Db, contractId: string): Promise<EscrowAnomalyRow[]> {
  return db
    .select()
    .from(escrowAnomalies)
    .where(and(eq(escrowAnomalies.contractId, contractId), isNull(escrowAnomalies.resolvedAt)));
}

export interface ListAnomaliesFilters {
  /** `"open"` (default) or `"all"`. */
  state?: "open" | "resolved" | "all";
  kind?: string;
  bookingId?: string;
  limit?: number;
}

export async function listEscrowAnomalies(db: Db, filters: ListAnomaliesFilters = {}): Promise<EscrowAnomalyRow[]> {
  const state = filters.state ?? "open";
  const conditions = [];
  if (state === "open") conditions.push(isNull(escrowAnomalies.resolvedAt));
  else if (state === "resolved") conditions.push(sql`${escrowAnomalies.resolvedAt} IS NOT NULL`);
  if (filters.kind) conditions.push(eq(escrowAnomalies.kind, filters.kind));
  if (filters.bookingId) conditions.push(eq(escrowAnomalies.bookingId, filters.bookingId));
  const limit = Number.isInteger(filters.limit) && filters.limit! > 0 ? Math.min(filters.limit!, 500) : 100;
  const query = db.select().from(escrowAnomalies);
  const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
  return filtered.orderBy(desc(escrowAnomalies.lastSeenAt)).limit(limit);
}

/** `true` when this escrow has an open anomaly Pactly should not re-evaluate
 * yet -- exponential backoff from the first sight, capped. A changed ledger
 * sequence means new evidence, so the caller resets the backoff instead. */
export function isAnomalyBackedOff(
  openAnomalies: readonly EscrowAnomalyRow[],
  currentLedgerSeq: string | undefined,
  nowMs: number,
  baseMs: number,
  ceilingMs: number,
): boolean {
  if (openAnomalies.length === 0) return false;
  const newest = openAnomalies.reduce((latest, row) => (row.lastSeenAt > latest.lastSeenAt ? row : latest));
  if (currentLedgerSeq !== undefined && newest.ledgerSeq !== null && currentLedgerSeq !== newest.ledgerSeq) {
    return false;
  }
  const exponent = Math.min(Math.max(newest.occurrences - 1, 0), 20);
  const delay = Math.min(baseMs * 2 ** exponent, ceilingMs);
  return nowMs - newest.lastSeenAt < delay;
}

export async function acknowledgeEscrowAnomaly(
  db: Db,
  id: string,
  adminWallet: string,
  note: string | null,
  now: number,
): Promise<boolean> {
  const result = await db
    .update(escrowAnomalies)
    .set({ acknowledgedAt: now, acknowledgedBy: adminWallet, note })
    .where(eq(escrowAnomalies.id, id));
  return result.changes > 0;
}

export async function getEscrowAnomaly(db: Db, id: string): Promise<EscrowAnomalyRow | undefined> {
  const rows = await db.select().from(escrowAnomalies).where(eq(escrowAnomalies.id, id)).limit(1);
  return rows[0];
}

/** One query for a whole list of bookings, for the booking view's own
 * "chain state cannot be confirmed" flag. */
export async function getOpenAnomaliesForBookings(db: Db, bookingIds: string[]): Promise<Map<string, EscrowAnomalyRow[]>> {
  if (bookingIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(escrowAnomalies)
    .where(and(inArray(escrowAnomalies.bookingId, bookingIds), isNull(escrowAnomalies.resolvedAt)));
  const result = new Map<string, EscrowAnomalyRow[]>();
  for (const row of rows) {
    if (!row.bookingId) continue;
    const list = result.get(row.bookingId);
    if (list) list.push(row);
    else result.set(row.bookingId, [row]);
  }
  return result;
}

/** The two sides of the booking view's flag; kept here so both the single
 * read and a list use one definition. */
export function bookingChainStateUnconfirmed(anomalies: readonly EscrowAnomalyRow[] | undefined): boolean {
  return (anomalies ?? []).some((row) => row.resolvedAt === null);
}

/** Issue #246: persisted slot-conflict report. Inserts once; a repeat only
 * moves `lastSeenAt`. Returns `true` for a freshly reported pair. */
export function recordSlotConflictSync(
  db: DbOrTx,
  slotId: string,
  bookingIdA: string,
  bookingIdB: string,
  now: number,
): boolean {
  const [first, second] = [bookingIdA, bookingIdB].sort() as [string, string];
  const existing = db
    .select({ id: slotConflictReports.id })
    .from(slotConflictReports)
    .where(
      and(
        eq(slotConflictReports.slotId, slotId),
        eq(slotConflictReports.bookingIdA, first),
        eq(slotConflictReports.bookingIdB, second),
      ),
    )
    .limit(1)
    .get();
  if (existing) {
    db.update(slotConflictReports)
      .set({ lastSeenAt: now })
      .where(eq(slotConflictReports.id, existing.id))
      .run();
    return false;
  }
  db.insert(slotConflictReports)
    .values({ id: randomUUID(), slotId, bookingIdA: first, bookingIdB: second, firstSeenAt: now, lastSeenAt: now })
    .run();
  return true;
}
