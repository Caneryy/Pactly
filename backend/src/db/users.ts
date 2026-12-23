/**
 * The only place SQL touches the passkey pivot's three tables: `users`
 * (one per person, carrying their custodial account), `passkey_credentials`
 * and `webauthn_challenges`. Read by `../auth/passkey.ts` and
 * `../custodial/*`; never by a route directly.
 */
import { and, eq, lt } from "drizzle-orm";

import type { Db, DbOrTx } from "./client.js";
import { passkeyCredentials, users, webauthnChallenges, type WebauthnChallengeKind } from "./schema.js";

export type UserRow = typeof users.$inferSelect;
export type PasskeyCredentialRow = typeof passkeyCredentials.$inferSelect;
export type WebauthnChallengeRow = typeof webauthnChallenges.$inferSelect;

export async function getUserByWalletAddress(db: Db, walletAddress: string): Promise<UserRow | undefined> {
  const [row] = await db.select().from(users).where(eq(users.walletAddress, walletAddress)).limit(1);
  return row;
}

export async function getUserById(db: Db, id: string): Promise<UserRow | undefined> {
  const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return row;
}

export interface InsertUserInput {
  id: string;
  displayName: string;
  walletAddress: string;
  encryptedSecret: string;
  createdAt: number;
}

export interface InsertPasskeyCredentialInput {
  id: string;
  userId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  createdAt: number;
}

/** Inserts the user and their first credential together -- either both
 * rows land or neither does (a credential id that already exists, say,
 * must never leave an orphan user holding a fresh custodial key nobody can
 * sign in to). better-sqlite3 transactions are synchronous end to end, so
 * the callback uses `.run()`, never `await`. */
export function insertUserWithCredentialSync(db: Db, user: InsertUserInput, credential: InsertPasskeyCredentialInput): void {
  db.transaction((tx) => {
    tx.insert(users).values(user).run();
    tx.insert(passkeyCredentials)
      .values({ ...credential, transports: JSON.stringify(credential.transports) })
      .run();
  });
}

/** Test-only seam (and a future "import an existing account" hook): a user
 * row with no passkey, for exercising the custodial signer directly. */
export async function insertUser(db: Db, user: InsertUserInput): Promise<void> {
  await db.insert(users).values(user);
}

export async function setUserAccountFlags(
  db: Db,
  userId: string,
  flags: { funded?: boolean; usdcTrustline?: boolean },
): Promise<void> {
  await db.update(users).set(flags).where(eq(users.id, userId));
}

/** Moves a passkey-kit identity from a `C…` contract id onto its `G…` rail
 * account (SEP-6 / Trustless Work need a classic key, not a smart wallet). */
export async function updateUserWalletAndSecret(
  db: Db,
  userId: string,
  patch: { walletAddress: string; encryptedSecret: string; funded?: boolean; usdcTrustline?: boolean },
): Promise<void> {
  await db.update(users).set(patch).where(eq(users.id, userId));
}

export async function getPasskeyCredentialById(db: Db, id: string): Promise<PasskeyCredentialRow | undefined> {
  const [row] = await db.select().from(passkeyCredentials).where(eq(passkeyCredentials.id, id)).limit(1);
  return row;
}

export function updatePasskeyCounterSync(db: DbOrTx, id: string, counter: number): void {
  db.update(passkeyCredentials).set({ counter }).where(eq(passkeyCredentials.id, id)).run();
}

/** Every credential a user has registered -- the step-up assertion's own
 * `allowCredentials` list, and the check that a wallet has any passkey at
 * all before a money action can ask for one. */
export async function listPasskeyCredentialsByUserId(db: Db, userId: string): Promise<PasskeyCredentialRow[]> {
  return db.select().from(passkeyCredentials).where(eq(passkeyCredentials.userId, userId));
}

/** Records (or refreshes) a passkey-kit credential against the user who
 * owns the smart wallet. The key is the credential id, so reconnecting the
 * same passkey overwrites rather than duplicating; the public key is
 * COSE-encoded, the shape `verifyAuthenticationResponse` expects. */
export async function upsertPasskeyCredential(db: Db, credential: InsertPasskeyCredentialInput): Promise<void> {
  await db
    .insert(passkeyCredentials)
    .values({ ...credential, transports: JSON.stringify(credential.transports) })
    .onConflictDoUpdate({
      target: passkeyCredentials.id,
      set: {
        userId: credential.userId,
        publicKey: credential.publicKey,
        // Never resets the counter: a reconnect must not erase the replay
        // protection an earlier assertion's own counter advance bought.
        transports: JSON.stringify(credential.transports),
      },
    });
}

export interface InsertWebauthnChallengeInput {
  id: string;
  kind: WebauthnChallengeKind;
  challenge: string;
  userId?: string;
  displayName?: string;
  expiresAt: number;
  walletContract?: string;
  credentialId?: string;
}

export async function insertWebauthnChallenge(db: Db, input: InsertWebauthnChallengeInput): Promise<void> {
  db.delete(webauthnChallenges).where(lt(webauthnChallenges.expiresAt, Date.now())).run();
  await db.insert(webauthnChallenges).values({
    id: input.id,
    kind: input.kind,
    challenge: input.challenge,
    userId: input.userId ?? null,
    displayName: input.displayName ?? null,
    expiresAt: input.expiresAt,
    walletContract: input.walletContract,
    credentialId: input.credentialId,
  });
}

/**
 * Consumes a challenge: deletes the row and returns it, or `undefined` when
 * no row of that `kind` has that id (never issued, already consumed, or the
 * other ceremony's). Delete-and-return is one statement, so two concurrent
 * verifies of the same ceremony can never both succeed. An expired row is
 * still returned (and still deleted) -- the caller decides what expiry
 * means, since "gone" and "too old" map to the same response either way.
 */
export async function consumeWebauthnChallenge(
  db: Db,
  id: string,
  kind: WebauthnChallengeKind,
): Promise<WebauthnChallengeRow | undefined> {
  const [row] = await db
    .delete(webauthnChallenges)
    .where(and(eq(webauthnChallenges.id, id), eq(webauthnChallenges.kind, kind)))
    .returning();
  return row;
}

export function deleteWalletCredential(db: Db, userId: string, id: string) {
  db.delete(passkeyCredentials).where(and(eq(passkeyCredentials.userId, userId), eq(passkeyCredentials.id, id))).run();
}

export function saveVerifiedWalletCredential(db: Db, credential: InsertPasskeyCredentialInput, walletContract: string) {
  return db.transaction(tx => {
    const prior = tx.select().from(passkeyCredentials).where(eq(passkeyCredentials.id, credential.id)).get();
    if (!prior) {
      tx.insert(passkeyCredentials).values({ ...credential, transports: JSON.stringify(credential.transports), walletContract }).run();
      return true;
    }
    if (prior.userId !== credential.userId || (prior.walletContract && prior.walletContract !== walletContract)) return false;
    if (prior.publicKey === credential.publicKey && prior.counter > 0 && prior.counter >= credential.counter) return false;
    tx.update(passkeyCredentials).set({
      walletContract, publicKey: credential.publicKey, counter: credential.counter,
      transports: JSON.stringify(credential.transports), failedAttempts: 0, failuresResetAt: null,
    }).where(eq(passkeyCredentials.id, credential.id)).run();
    return true;
  }, { behavior: "immediate" });
}
