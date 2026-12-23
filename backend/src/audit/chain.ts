/**
 * How an audit entry is hashed. Changing anything here makes every existing
 * chain fail verification, so a new format needs a new version string and
 * has to keep the old one readable.
 */
import { createHash } from "node:crypto";

/** What the first entry names as its predecessor. */
export const GENESIS_HASH = "0".repeat(64);

const FORMAT = "pactly-audit-v1";

export interface HashedAuditFields {
  seq: number;
  prevHash: string;
  actorWallet: string | null;
  role: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  txHash: string | null;
  requestId: string | null;
  createdAt: number;
  /** The stored JSON text itself, never a re-serialized object. */
  detail: string;
}

export function computeAuditHash(entry: HashedAuditFields): string {
  // A JSON array keeps the fields apart: no value can run into the next one.
  const content = JSON.stringify([
    FORMAT,
    entry.seq,
    entry.prevHash,
    entry.actorWallet,
    entry.role,
    entry.action,
    entry.targetType,
    entry.targetId,
    entry.txHash,
    entry.requestId,
    entry.createdAt,
    entry.detail,
  ]);
  return createHash("sha256").update(content).digest("hex");
}

/** An admin's free-text reason may name a person, so the chain holds only this
 * digest of it. The random decision id keeps a short reason from being
 * guessed from the digest alone. */
export function computeReasonHash(decisionId: string, reason: string): string {
  return createHash("sha256").update(JSON.stringify([decisionId, reason])).digest("hex");
}
