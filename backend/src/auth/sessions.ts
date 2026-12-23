import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { pactlySessions, rotatedRenewals } from "../db/schema.js";
import { issuePactlyJwt, JWT_TTL_SECONDS } from "./challenge.js";
import { config } from "../config.js";

export const SESSION_IDLE_SECONDS = config.pactlySessionIdleSeconds;
const DEVICE_MAX_LENGTH = 120;

export class RenewalError extends Error {
  constructor() {
    super("This session has ended. Sign in again.");
  }
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newRenewalToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface SessionView {
  id: string;
  device: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  current: boolean;
}

/** User agents are display-only data; trim control characters and bound the row. */
function deviceDescription(userAgent?: string): string {
  return (userAgent ?? "Unknown browser").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, DEVICE_MAX_LENGTH) || "Unknown browser";
}

export async function createPactlySession(
  db: Db,
  walletAddress: string,
  userAgent?: string,
  now = Date.now(),
): Promise<{ token: string; renewalToken: string; sessionId: string; walletAddress: string; expiresAt: number }> {
  const sessionId = randomUUID();
  const renewalToken = newRenewalToken();
  db.insert(pactlySessions).values({
    id: sessionId,
    walletAddress,
    createdAt: now,
    lastSeenAt: now,
    device: deviceDescription(userAgent),
    renewalHash: hash(renewalToken),
  }).run();
  return {
    token: await issuePactlyJwt(walletAddress, { now: () => new Date(now), sessionId }),
    renewalToken,
    sessionId,
    walletAddress,
    expiresAt: now + JWT_TTL_SECONDS * 1000,
  };
}

/** The active row is checked for every protected request, including money actions. */
export function touchPactlySession(db: Db, sessionId: string, walletAddress: string, now = Date.now()): boolean {
  const row = db.select().from(pactlySessions).where(and(eq(pactlySessions.id, sessionId), eq(pactlySessions.walletAddress, walletAddress))).get();
  if (!row || row.revokedAt !== null) return false;
  if (now - row.lastSeenAt >= SESSION_IDLE_SECONDS * 1000) {
    revokePactlySession(db, sessionId, walletAddress, now);
    return false;
  }
  const updated = db.update(pactlySessions).set({ lastSeenAt: now })
    .where(and(eq(pactlySessions.id, sessionId), eq(pactlySessions.walletAddress, walletAddress), isNull(pactlySessions.revokedAt))).run();
  return updated.changes > 0;
}

export function revokePactlySession(db: Db, sessionId: string, walletAddress: string, now = Date.now()): boolean {
  const result = db.update(pactlySessions).set({ revokedAt: now })
    .where(and(eq(pactlySessions.id, sessionId), eq(pactlySessions.walletAddress, walletAddress), isNull(pactlySessions.revokedAt))).run();
  return result.changes > 0;
}

export function listPactlySessions(db: Db, walletAddress: string, currentId: string): SessionView[] {
  return db.select().from(pactlySessions).where(eq(pactlySessions.walletAddress, walletAddress)).all()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((row) => ({ id: row.id, device: row.device, createdAt: row.createdAt, lastSeenAt: row.lastSeenAt,
      revokedAt: row.revokedAt, current: row.id === currentId }));
}

/** A spent token is retained so even an old retry after a lost response revokes the session. */
export async function rotatePactlySession(db: Db, renewalToken: string, now = Date.now()) {
  if (typeof renewalToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(renewalToken)) throw new RenewalError();
  const oldHash = hash(renewalToken);
  const nextToken = newRenewalToken();
  const nextHash = hash(nextToken);
  const result = db.transaction((tx) => {
    const spent = tx.select().from(rotatedRenewals).where(eq(rotatedRenewals.renewalHash, oldHash)).get();
    if (spent) {
      tx.update(pactlySessions).set({ revokedAt: now })
        .where(and(eq(pactlySessions.id, spent.sessionId), isNull(pactlySessions.revokedAt))).run();
      return undefined;
    }
    const session = tx.select().from(pactlySessions).where(eq(pactlySessions.renewalHash, oldHash)).get();
    if (!session || session.revokedAt !== null) return undefined;
    if (now - session.lastSeenAt >= SESSION_IDLE_SECONDS * 1000) {
      tx.update(pactlySessions).set({ revokedAt: now }).where(eq(pactlySessions.id, session.id)).run();
      return undefined;
    }
    tx.insert(rotatedRenewals).values({ renewalHash: oldHash, sessionId: session.id }).run();
    tx.update(pactlySessions).set({ renewalHash: nextHash, lastSeenAt: now })
      .where(eq(pactlySessions.id, session.id)).run();
    return { sessionId: session.id, walletAddress: session.walletAddress };
  });
  if (!result) throw new RenewalError();
  return { ...result, token: await issuePactlyJwt(result.walletAddress, { now: () => new Date(now), sessionId: result.sessionId }),
    renewalToken: nextToken, expiresAt: now + JWT_TTL_SECONDS * 1000 };
}

export function revokeIdlePactlySessions(db: Db, now = Date.now()): number {
  const result = db.update(pactlySessions).set({ revokedAt: now })
    .where(and(isNull(pactlySessions.revokedAt), lte(pactlySessions.lastSeenAt, now - SESSION_IDLE_SECONDS * 1000))).run();
  return result.changes;
}

/** Spent renewal tokens only matter while their session can still be
 * revoked; once it is revoked they are deleted. */
export function purgeRotatedRenewals(db: Db): number {
  const revoked = db.select({ id: pactlySessions.id }).from(pactlySessions).where(isNotNull(pactlySessions.revokedAt));
  return db.delete(rotatedRenewals).where(inArray(rotatedRenewals.sessionId, revoked)).run().changes;
}
