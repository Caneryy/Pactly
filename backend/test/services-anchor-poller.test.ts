/**
 * Issue #252: the runner polls anchor deposits and cash-outs. The anchor
 * fetch and the clock are injected.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";

import { pollAnchorTransfersOnce, MAX_HOLD_EXTENSION_SECONDS } from "../src/services/anchorPoller.js";
import { getCashOut } from "../src/services/cashOut.js";
import { declineHold, holdSlot } from "../src/services/booking.js";
import { getProviderProfileById } from "../src/db/providerProfiles.js";
import { getBookingById } from "../src/db/bookings.js";
import { insertCashOutSync, getCashOutById } from "../src/db/cashOuts.js";
import { upsertAnchorJwt } from "../src/db/anchorJwts.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { listAnchorStatusTransitions } from "../src/db/anchorPoll.js";
import { getEscrowEventsForBooking } from "../src/db/escrowEvents.js";
import { resetSep38CacheForTests } from "../src/anchor/sep38.js";
import { resetUsdcAssetCacheForTests } from "../src/anchor/usdc.js";
import type { AnchorFetchLike } from "../src/anchor/http.js";
import { openLocalDeposit } from "../src/services/localDeposit.js";
import { closeDatabase, openTestDatabase, seedProviderProfile } from "./helpers.js";

const HOME = "tr-mock-anchor.fly.dev";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function toml(): string {
  return `
WEB_AUTH_ENDPOINT="https://${HOME}/auth"
SIGNING_KEY="${Keypair.random().publicKey()}"
TRANSFER_SERVER="https://${HOME}/sep6"
KYC_SERVER="https://${HOME}/sep12"
ANCHOR_QUOTE_SERVER="https://${HOME}/sep38"

[[CURRENCIES]]
code="USDC"
issuer="${USDC_ISSUER}"

[[CURRENCIES]]
code="TRY"
display_decimals=2
`;
}

function fakeJwt(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub, iat: now, exp: now + 86_400 })).toString("base64url");
  return `${header}.${payload}.unsigned`;
}

function router(state: { txStatus: string; calls: number; fail?: boolean }): AnchorFetchLike {
  const body = toml();
  return async (url) => {
    const parsed = new URL(url);
    const json = (status: number, payload: unknown) => ({
      ok: status < 300,
      status,
      json: async () => payload,
      text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
    });
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep38/info") {
      return json(200, { assets: [{ asset: `stellar:USDC:${USDC_ISSUER}` }, { asset: "iso4217:TRY" }] });
    }
    if (parsed.pathname === "/sep38/price") return json(200, { buy_amount: "97.51" });
    if (parsed.pathname === "/sep6/info") return json(200, { deposit: { USDC: { enabled: true } }, withdraw: { USDC: { enabled: true } } });
    if (parsed.pathname === "/sep12/customer") return json(200, { status: "ACCEPTED" });
    if (parsed.pathname === "/sep6/deposit") {
      return json(200, { id: "dep-1", amount_in: "97.51", instructions: { iban: { value: "TR00" } } });
    }
    if (parsed.pathname === "/sep6/transaction") {
      state.calls += 1;
      if (state.fail) return json(503, { error: "down" });
      return json(200, { transaction: { id: parsed.searchParams.get("id") ?? "dep-1", status: state.txStatus, amount_in: "97.51" } });
    }
    throw new Error(`unexpected ${url}`);
  };
}

async function openDeposit(result: ReturnType<typeof openTestDatabase>, client: string, fetchImpl: AnchorFetchLike) {
  const providerProfileId = await seedProviderProfile(result, { isApproved: true, priceAmount: "10000000", depositRateBps: 2000 });
  const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
  await replaceFutureSlots(result.db, providerProfileId, [slotStartsAt]);
  const hold = await holdSlot(result.db, { providerProfileId, clientWalletAddress: client, slotStartsAt }, {
    resolveUsdcAsset: async () => ({ contractId: "CUSDCFAKE00000000000000000000000000000000000000000" }),
  });
  await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 3_600_000, updatedAt: Date.now() });
  await openLocalDeposit(result.db, hold.bookingId, client, { fetchImpl, hasTrustline: async () => true });
  return hold;
}

test("a transfer completes with no client request and records an in-app event", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_user_transfer_start", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    state.txStatus = "completed";
    const nowMs = Date.now() + 20_000;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => nowMs });
    const booking = await getBookingById(result.db, hold.bookingId);
    assert.equal(booking?.anchorDepositStatus, "completed");
    const events = await getEscrowEventsForBooking(result.db, hold.bookingId, client);
    assert.ok(events.some((event) => event.type === "deposit-received"));
    const transitions = await listAnchorStatusTransitions(result.db, "deposit", hold.bookingId);
    assert.equal(transitions.at(-1)?.status, "completed");
    assert.equal(transitions.at(-1)?.previousStatus, "pending_user_transfer_start");
  } finally {
    closeDatabase(result);
  }
});

test("the hold is extended up to the limit and no further", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_anchor", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    const opened = await getBookingById(result.db, hold.bookingId);
    const cap = Math.floor((opened?.createdAt ?? 0) / 1000) + MAX_HOLD_EXTENSION_SECONDS;
    const before = opened?.holdExpiresAt ?? 0;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() + 20_000 });
    const extended = await getBookingById(result.db, hold.bookingId);
    assert.ok((extended?.holdExpiresAt ?? 0) > before);
    assert.ok((extended?.holdExpiresAt ?? 0) <= cap);

    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => (cap + 30) * 1000 });
    const afterCap = await getBookingById(result.db, hold.bookingId);
    assert.equal(afterCap?.holdExpiresAt, extended?.holdExpiresAt);
    assert.ok((afterCap?.holdExpiresAt ?? 0) <= cap);
  } finally {
    closeDatabase(result);
  }
});

test("an expired anchor token marks the transfer for re-authentication", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_anchor", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() - 1, updatedAt: Date.now() });
    const before = state.calls;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() + 20_000 });
    const booking = await getBookingById(result.db, hold.bookingId);
    assert.equal(booking?.anchorDepositNeedsReauth, 1);
    assert.equal(state.calls, before);
  } finally {
    closeDatabase(result);
  }
});

test("a failed transfer releases the hold", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "error", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() + 20_000 });
    const booking = await getBookingById(result.db, hold.bookingId);
    assert.equal(booking?.holdReleaseReason, "transfer-failed");
    assert.ok(booking?.holdReleasedAt);
  } finally {
    closeDatabase(result);
  }
});

test("a cash-out completes from the runner and GET reads the stored row", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const now = Math.floor(Date.now() / 1000);
    insertCashOutSync(result.db, {
      id: "cash-1",
      providerWalletAddress: provider,
      anchorTransactionId: "wd-1",
      treasuryAccount: Keypair.random().publicKey(),
      memo: "1",
      memoType: "id",
      amount: "10000000",
      fiatAmount: "97.51",
      fiatCurrency: "TRY",
      anchorStatus: "pending_anchor",
      status: "sent",
      createdAt: now - 30,
      updatedAt: now - 30,
    });
    await upsertAnchorJwt(result.db, { walletAddress: provider, jwt: fakeJwt(provider), expiresAt: Date.now() + 3_600_000, updatedAt: Date.now() });
    const state = { txStatus: "completed", calls: 0 };
    const fetchImpl = router(state);
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() });
    const row = await getCashOutById(result.db, "cash-1");
    assert.equal(row?.status, "paid_out");
    const before = state.calls;
    const view = await getCashOut(result.db, provider, "cash-1", { fetchImpl });
    assert.equal(view.status, "paid_out");
    assert.equal(state.calls, before);
  } finally {
    closeDatabase(result);
  }
});

test("an expired cash-out token marks the payout and GET makes no anchor call", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const now = Math.floor(Date.now() / 1000);
    insertCashOutSync(result.db, {
      id: "cash-2",
      providerWalletAddress: provider,
      anchorTransactionId: "wd-2",
      treasuryAccount: Keypair.random().publicKey(),
      memo: "2",
      memoType: "id",
      amount: "10000000",
      fiatAmount: "97.51",
      fiatCurrency: "TRY",
      anchorStatus: "pending_anchor",
      status: "sent",
      createdAt: now - 30,
      updatedAt: now - 30,
    });
    await upsertAnchorJwt(result.db, { walletAddress: provider, jwt: fakeJwt(provider), expiresAt: Date.now() - 1, updatedAt: Date.now() });
    const state = { txStatus: "completed", calls: 0 };
    const fetchImpl = router(state);
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() });
    const row = await getCashOutById(result.db, "cash-2");
    assert.equal(row?.needsReauth, 1);
    assert.equal(row?.status, "sent");
    assert.equal(state.calls, 0);
    const view = await getCashOut(result.db, provider, "cash-2", { fetchImpl });
    assert.equal(view.needsReauth, true);
    assert.equal(state.calls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("a failed cash-out is stored by the runner", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const now = Math.floor(Date.now() / 1000);
    insertCashOutSync(result.db, {
      id: "cash-3",
      providerWalletAddress: provider,
      anchorTransactionId: "wd-3",
      treasuryAccount: Keypair.random().publicKey(),
      memo: "3",
      memoType: "id",
      amount: "10000000",
      fiatAmount: "97.51",
      fiatCurrency: "TRY",
      anchorStatus: "pending_anchor",
      status: "sent",
      createdAt: now - 30,
      updatedAt: now - 30,
    });
    await upsertAnchorJwt(result.db, { walletAddress: provider, jwt: fakeJwt(provider), expiresAt: Date.now() + 3_600_000, updatedAt: Date.now() });
    const state = { txStatus: "error", calls: 0 };
    await pollAnchorTransfersOnce(result.db, { fetchImpl: router(state), now: () => Date.now() });
    const row = await getCashOutById(result.db, "cash-3");
    assert.equal(row?.status, "failed");
    assert.equal(row?.anchorStatus, "error");
  } finally {
    closeDatabase(result);
  }
});

test("an unreachable anchor keeps the last deposit status and extends the hold under the cap", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_anchor", calls: 0, fail: true };
    const hold = await openDeposit(result, client, router({ txStatus: "pending_anchor", calls: 0 }));
    const opened = await getBookingById(result.db, hold.bookingId);
    await pollAnchorTransfersOnce(result.db, { fetchImpl: router(state), now: () => Date.now() + 20_000 });
    const after = await getBookingById(result.db, hold.bookingId);
    assert.equal(after?.anchorDepositStatus, opened?.anchorDepositStatus);
    assert.ok((after?.holdExpiresAt ?? 0) >= (opened?.holdExpiresAt ?? 0));
  } finally {
    closeDatabase(result);
  }
});

test("a completion after the hold lapsed does not revive the hold", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "completed", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    const opened = await getBookingById(result.db, hold.bookingId);
    const lapsedAt = ((opened?.holdExpiresAt ?? 0) + 5) * 1000;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => lapsedAt });
    const after = await getBookingById(result.db, hold.bookingId);
    assert.equal(after?.anchorDepositStatus, "completed");
    assert.equal(after?.holdExpiresAt, opened?.holdExpiresAt);
  } finally {
    closeDatabase(result);
  }
});

test("an unknown anchor status does not release the hold", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_external", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() + 20_000 });
    const booking = await getBookingById(result.db, hold.bookingId);
    assert.equal(booking?.anchorDepositStatus, "pending_external");
    assert.equal(booking?.holdReleasedAt, null);
  } finally {
    closeDatabase(result);
  }
});

test("a declined booking is not held again when its transfer is still pending", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_anchor", calls: 0 };
    const fetchImpl = router(state);
    const hold = await openDeposit(result, client, fetchImpl);
    const booking = await getBookingById(result.db, hold.bookingId);
    const profile = await getProviderProfileById(result.db, booking?.providerProfileId ?? "");
    await declineHold(result.db, hold.bookingId, profile?.walletAddress ?? "");
    const declined = await getBookingById(result.db, hold.bookingId);
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() + 20_000 });
    const after = await getBookingById(result.db, hold.bookingId);
    assert.equal(after?.holdExpiresAt, declined?.holdExpiresAt);
    assert.ok(after?.declinedAt);
  } finally {
    closeDatabase(result);
  }
});

test("one pass stops at the anchor call cap", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const state = { txStatus: "pending_anchor", calls: 0 };
    const fetchImpl = router(state);
    await openDeposit(result, Keypair.random().publicKey(), fetchImpl);
    await openDeposit(result, Keypair.random().publicKey(), fetchImpl);
    const outcome = await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => Date.now() + 20_000, callCap: 1 });
    assert.equal(outcome.calls, 1);
    assert.equal(state.calls, 1);
  } finally {
    closeDatabase(result);
  }
});

test("the runner polls an open anchor deposit", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const { runRunnerTicksOnce } = await import("../src/runner.js");
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_anchor", calls: 0 };
    const fetchImpl = router(state);
    await openDeposit(result, client, fetchImpl);
    await runRunnerTicksOnce(result.db, {
      log: () => undefined,
      now: () => Date.now() + 20_000,
      anchorFetch: fetchImpl,
      reconcilerConfigComplete: () => false,
    });
    assert.equal(state.calls, 1);
  } finally {
    closeDatabase(result);
  }
});

test("a second runner skips the anchor poll while the job lease is held", async () => {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  try {
    const { tryAcquireJobLease } = await import("../src/db/jobs.js");
    const { runRunnerTicksOnce } = await import("../src/runner.js");
    const nowMs = Date.now();
    assert.equal(
      tryAcquireJobLease(result.db, {
        name: "anchor-poll",
        owner: "holder",
        now: nowMs,
        leaseMs: 30_000,
        skewToleranceMs: 0,
        ignoreSchedule: true,
      }),
      true,
    );
    const client = Keypair.random().publicKey();
    const state = { txStatus: "pending_anchor", calls: 0 };
    await openDeposit(result, client, router(state));
    const before = state.calls;
    await runRunnerTicksOnce(result.db, {
      log: () => undefined,
      now: () => nowMs + 20_000,
      anchorFetch: router(state),
      reconcilerConfigComplete: () => false,
    });
    assert.equal(state.calls, before, "a held anchor-poll lease must stop a second pass");
  } finally {
    closeDatabase(result);
  }
});
