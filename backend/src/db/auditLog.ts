/**
 * The hash-chained audit log: the only place SQL touches `audit_log`.
 *
 * Entries are appended inside the transaction of the change they describe
 * ({@link auditedTransaction}), so neither can exist without the other. The
 * table's own triggers reject updates, deletes and an entry that does not
 * extend the chain.
 */
import { and, asc, desc, eq, gt, inArray, isNotNull, lte, or } from "drizzle-orm";

import { computeAuditHash, GENESIS_HASH } from "../audit/chain.js";
import { currentRequestId } from "../audit/requestContext.js";
import type { Db, DbOrTx } from "./client.js";
import { auditLog, type AdminDecisionAction, type AuditRole, type AuditTargetType } from "./schema.js";

type EscrowStep = "deploy" | "fund" | "complete" | "approve" | "release" | "dispute" | "resolve";

export type AuditAction =
  | `build.${EscrowStep | "balance" | "cash-out"}`
  | `submit.${EscrowStep}`
  | "confirm.passkey"
  | "sign.server"
  | `chain.${string}`
  | "balance.paid-platform"
  | "balance.paid-unrecorded"
  | "balance.paid-cash"
  | "balance.corrected"
  | "cash-out.sent"
  | "cash-out.paid_out"
  | "cash-out.failed"
  | "hold.cancelled"
  | "hold.declined"
  | `admin.${
      | AdminDecisionAction
      | "note-application"
      | "suspend-provider"
      | "unsuspend-provider"
      | "create-category"
      | "show-category"
      | "hide-category"}`;

/** A fixed list on purpose. An entry can never be edited or removed, so no
 * name, e-mail, note or other free text may ever get in. */
export interface AuditDetail {
  /** Smallest units. */
  amount?: string;
  previousAmount?: string;
  asset?: string;
  contractId?: string;
  ledgerSeq?: string;
  escrowState?: string;
  outcome?: string;
  /** A fixed code such as `client-no-show`, never the written note. */
  reasonCode?: string;
  /** Stellar operation types of a signed transaction. */
  operations?: string[];
  decisionId?: string;
  reasonHash?: string;
  /** Copied from `admin_decision_audit` when the chain was created. */
  imported?: true;
}

export interface NewAuditEntry {
  /** `null` only for what no wallet did, such as an event read from the chain. */
  actorWallet: string | null;
  role: AuditRole;
  action: AuditAction;
  target?: { type: AuditTargetType; id: string };
  txHash?: string;
  detail?: AuditDetail;
  /** UTC epoch milliseconds, defaults to now. */
  createdAt?: number;
}

export type AuditEntryRow = typeof auditLog.$inferSelect;

/** Takes the write lock before anything is read, so a second connection
 * waits for its turn instead of building on a chain head that has moved. */
export function auditedTransaction<T>(db: Db, fn: (tx: DbOrTx) => T): T {
  return db.transaction((tx) => fn(tx), { behavior: "immediate" });
}

/** Call only inside {@link auditedTransaction}, next to the change itself. */
export function appendAuditEntrySync(tx: DbOrTx, entry: NewAuditEntry): void {
  const last = tx.select({ seq: auditLog.seq, hash: auditLog.hash }).from(auditLog).orderBy(desc(auditLog.seq)).limit(1).get();
  const fields = {
    seq: (last?.seq ?? 0) + 1,
    prevHash: last?.hash ?? GENESIS_HASH,
    actorWallet: entry.actorWallet,
    role: entry.role,
    action: entry.action,
    targetType: entry.target?.type ?? null,
    targetId: entry.target?.id ?? null,
    txHash: entry.txHash?.toLowerCase() ?? null,
    requestId: currentRequestId() ?? null,
    createdAt: entry.createdAt ?? Date.now(),
    detail: JSON.stringify(entry.detail ?? {}),
  };
  tx.insert(auditLog).values({ ...fields, hash: computeAuditHash(fields) }).run();
}

export interface AuditHead {
  seq: number;
  hash: string;
}

/** `undefined` while the log is empty. */
export async function getAuditHead(db: Db): Promise<AuditHead | undefined> {
  return db.select({ seq: auditLog.seq, hash: auditLog.hash }).from(auditLog).orderBy(desc(auditLog.seq)).limit(1).get();
}

export const AUDIT_TRAIL_PAGE_SIZE = 200;

/** One booking's entries, oldest first. A server-side signature names only the
 * transaction it signed, so it is found through the hashes of the booking's
 * other entries. */
export async function listAuditTrailForBooking(db: Db, bookingId: string, afterSeq = 0): Promise<AuditEntryRow[]> {
  const ofBooking = and(eq(auditLog.targetType, "booking"), eq(auditLog.targetId, bookingId));
  const hashes = db.select({ txHash: auditLog.txHash }).from(auditLog).where(and(ofBooking, isNotNull(auditLog.txHash)));
  return db
    .select()
    .from(auditLog)
    .where(and(gt(auditLog.seq, afterSeq), or(ofBooking, inArray(auditLog.txHash, hashes))))
    .orderBy(asc(auditLog.seq))
    .limit(AUDIT_TRAIL_PAGE_SIZE);
}

export type AuditVerification =
  | { ok: true; entries: number; head: AuditHead | undefined }
  | { ok: false; entries: number; brokenAt: number; problem: string };

const VERIFY_BATCH_SIZE = 500;

/**
 * Walks the chain from its start and stops at the first entry that does not
 * fit. Reads a fixed number of entries at a time, however long the chain is.
 *
 * A chain cut short, as after restoring an older backup, is still a valid
 * chain. Only `expected`, a head recorded somewhere else, can reveal that.
 */
export async function verifyAuditChain(db: Db, expected?: AuditHead): Promise<AuditVerification> {
  // Entries appended while this runs are left for the next run.
  const end = (await getAuditHead(db))?.seq ?? 0;
  let head: AuditHead | undefined;
  for (;;) {
    const batch = await db
      .select()
      .from(auditLog)
      .where(and(gt(auditLog.seq, head?.seq ?? 0), lte(auditLog.seq, end)))
      .orderBy(asc(auditLog.seq))
      .limit(VERIFY_BATCH_SIZE);
    if (batch.length === 0) break;
    for (const row of batch) {
      const entries = head?.seq ?? 0;
      const seq: number = entries + 1;
      const broken = (problem: string): AuditVerification => ({ ok: false, entries, brokenAt: seq, problem });
      if (row.seq !== seq) return broken(`entry ${seq} is missing; the next one is ${row.seq}`);
      if (row.prevHash !== (head?.hash ?? GENESIS_HASH)) return broken("it does not point to the entry before it");
      if (row.hash !== computeAuditHash(row)) return broken("its contents do not match its hash");
      if (expected?.seq === seq && expected.hash !== row.hash) return broken("its hash is not the recorded one");
      head = { seq, hash: row.hash };
    }
  }
  const entries = head?.seq ?? 0;
  if (expected && expected.seq > entries) {
    return {
      ok: false,
      entries,
      brokenAt: entries + 1,
      problem: `the log ends at ${entries}, but entry ${expected.seq} was recorded earlier`,
    };
  }
  return { ok: true, entries, head };
}
