import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { verifyPactlyJwt } from "../src/auth/challenge.js";
import { issueMoneyAssertionToken, verifyMoneyAssertionToken } from "../src/auth/assertion.js";
import { createPactlySession, listPactlySessions, purgeRotatedRenewals, RenewalError, revokeIdlePactlySessions, revokePactlySession, rotatePactlySession, SESSION_IDLE_SECONDS, touchPactlySession } from "../src/auth/sessions.js";
import { pactlySessions, rotatedRenewals } from "../src/db/schema.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

test("sign-in persists a session and a hashed renewal token", async () => {
  const result = openTestDatabase();
  try {
    const wallet = Keypair.random().publicKey();
    const now = Date.now();
    const session = await createPactlySession(result.db, wallet, "Test Browser\nunsafe", now);
    const row = result.db.select().from(pactlySessions).where(eq(pactlySessions.id, session.sessionId)).get();
    assert.ok(row);
    assert.equal(row.walletAddress, wallet);
    assert.equal(row.createdAt, now);
    assert.equal(row.lastSeenAt, now);
    assert.equal(row.device, "Test Browser unsafe");
    assert.notEqual(row.renewalHash, session.renewalToken);
    assert.equal((await verifyPactlyJwt(session.token)).sessionId, session.sessionId);
    assert.equal(session.expiresAt, now + 300_000);
  } finally { closeDatabase(result); }
});

test("renewal rotates once; reuse, including after a lost response, revokes the whole session", async () => {
  const result = openTestDatabase();
  try {
    const wallet = Keypair.random().publicKey();
    const first = await createPactlySession(result.db, wallet);
    const second = await rotatePactlySession(result.db, first.renewalToken);
    assert.notEqual(first.token, second.token);
    assert.notEqual(first.renewalToken, second.renewalToken);
    assert.equal((await verifyPactlyJwt(second.token)).sessionId, first.sessionId);
    await assert.rejects(() => rotatePactlySession(result.db, first.renewalToken), RenewalError);
    assert.equal(touchPactlySession(result.db, first.sessionId, wallet), false);
    await assert.rejects(() => rotatePactlySession(result.db, second.renewalToken), RenewalError);
  } finally { closeDatabase(result); }
});

test("simultaneous renewal attempts cannot both succeed", async () => {
  const result = openTestDatabase();
  try {
    const first = await createPactlySession(result.db, Keypair.random().publicKey());
    const outcomes = await Promise.allSettled([
      rotatePactlySession(result.db, first.renewalToken),
      rotatePactlySession(result.db, first.renewalToken),
    ]);
    assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(touchPactlySession(result.db, first.sessionId, first.walletAddress), false);
  } finally { closeDatabase(result); }
});

test("device list is wallet scoped; targeted revocation and idle sweep stop access", async () => {
  const result = openTestDatabase();
  try {
    const wallet = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    const now = Date.now();
    const old = await createPactlySession(result.db, wallet, "Old", now - SESSION_IDLE_SECONDS * 1000 - 1);
    const current = await createPactlySession(result.db, wallet, "Current", now);
    const stranger = await createPactlySession(result.db, other, "Stranger", now);
    assert.deepEqual(listPactlySessions(result.db, wallet, current.sessionId).map((s) => [s.device, s.current]),
      [["Current", true], ["Old", false]]);
    assert.equal(revokePactlySession(result.db, stranger.sessionId, wallet), false);
    assert.equal(revokeIdlePactlySessions(result.db, now), 1);
    assert.equal(touchPactlySession(result.db, old.sessionId, wallet, now), false);
    assert.equal(touchPactlySession(result.db, current.sessionId, wallet, now), true);
    assert.equal(revokePactlySession(result.db, current.sessionId, wallet, now), true);
    assert.equal(touchPactlySession(result.db, current.sessionId, wallet, now), false);
    assert.equal(touchPactlySession(result.db, stranger.sessionId, other, now), true);
  } finally { closeDatabase(result); }
});

test("money assertions carry the issuing session id", async () => {
  const token = await issueMoneyAssertionToken(Keypair.random().publicKey(), { sessionId: "session-one" });
  assert.equal((await verifyMoneyAssertionToken(token)).sessionId, "session-one");
});

test("spent renewal tokens are purged once their session is revoked", async () => {
  const result = openTestDatabase();
  try {
    const wallet = Keypair.random().publicKey();
    const live = await createPactlySession(result.db, wallet);
    await rotatePactlySession(result.db, live.renewalToken);
    const ended = await createPactlySession(result.db, wallet);
    await rotatePactlySession(result.db, ended.renewalToken);
    revokePactlySession(result.db, ended.sessionId, wallet);
    assert.equal(purgeRotatedRenewals(result.db), 1);
    const left = result.db.select().from(rotatedRenewals).all();
    assert.deepEqual(left.map((row) => row.sessionId), [live.sessionId]);
  } finally { closeDatabase(result); }
});
