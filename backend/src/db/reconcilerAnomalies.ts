/** Issue #280: open reconciler anomalies listed on the admin operations page. */
import { randomUUID } from "node:crypto";

import { and, desc, eq } from "drizzle-orm";

import type { Db, DbOrTx } from "./client.js";
import { reconcilerAnomalies } from "./schema.js";

export type ReconcilerAnomalyRow = typeof reconcilerAnomalies.$inferSelect;

export interface NewReconcilerAnomaly {
  bookingId: string;
  contractId: string;
  reason: string;
  ledgerSeq: string;
  now?: number;
}

/** Records an anomaly; repeated observations of the same contract/ledger/
 * reason update the open row rather than duplicating it. */
export function recordReconcilerAnomalySync(db: DbOrTx, input: NewReconcilerAnomaly): string {
  const now = input.now ?? Date.now();
  const existing = db
    .select()
    .from(reconcilerAnomalies)
    .where(
      and(
        eq(reconcilerAnomalies.contractId, input.contractId),
        eq(reconcilerAnomalies.ledgerSeq, input.ledgerSeq),
        eq(reconcilerAnomalies.reason, input.reason),
        eq(reconcilerAnomalies.status, "open"),
      ),
    )
    .limit(1)
    .all()[0];
  if (existing) return existing.id;
  const id = randomUUID();
  db.insert(reconcilerAnomalies)
    .values({
      id,
      bookingId: input.bookingId,
      contractId: input.contractId,
      reason: input.reason,
      ledgerSeq: input.ledgerSeq,
      status: "open",
      createdAt: now,
    })
    .run();
  return id;
}

export async function listOpenReconcilerAnomalies(db: Db): Promise<ReconcilerAnomalyRow[]> {
  return db
    .select()
    .from(reconcilerAnomalies)
    .where(eq(reconcilerAnomalies.status, "open"))
    .orderBy(desc(reconcilerAnomalies.createdAt));
}

export async function listAllReconcilerAnomalies(db: Db): Promise<ReconcilerAnomalyRow[]> {
  return db.select().from(reconcilerAnomalies).orderBy(desc(reconcilerAnomalies.createdAt));
}

export async function getReconcilerAnomaly(db: Db, id: string): Promise<ReconcilerAnomalyRow | undefined> {
  return (await db.select().from(reconcilerAnomalies).where(eq(reconcilerAnomalies.id, id)).limit(1))[0];
}

export async function acknowledgeReconcilerAnomaly(
  db: Db,
  id: string,
  adminWallet: string,
  note: string,
  now: number,
): Promise<ReconcilerAnomalyRow | undefined> {
  await db
    .update(reconcilerAnomalies)
    .set({ status: "acknowledged", note, acknowledgedBy: adminWallet, acknowledgedAt: now })
    .where(and(eq(reconcilerAnomalies.id, id), eq(reconcilerAnomalies.status, "open")));
  return getReconcilerAnomaly(db, id);
}
