/**
 * Story 3.7's three balance routes (`POST /bookings/:id/balance/pay`,
 * `POST /bookings/:id/balance/submit`, `POST /bookings/:id/balance/
 * mark-cash`), driven through Hono's own `app.request(...)` -- same pattern
 * as `app-bookings.test.ts`/`app-booking-actions.test.ts`. Covers the I/O
 * matrix's own status codes and envelope shapes at the HTTP boundary, plus
 * that `GET /bookings/:id` and `GET /me/bookings` both carry `balanceState`
 * and the payment tx hash once paid (the spec's own "Lists" row).
 */
import "./testConfigEnv.js";
import { sessionAssertion, sessionJwt } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import type { HorizonAccountBalances, SwapPathFinder } from "../src/payments/swap.js";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { getBookingById, updateEscrowContractId, updateEscrowState } from "../src/db/bookings.js";
import { holdSlot } from "../src/services/booking.js";
import { config } from "../src/config.js";
import { closeDatabase, openTestDatabase, seedProviderProfile } from "./helpers.js";

const FAKE_USDC = { code: "USDC", issuer: Keypair.random().publicKey(), contractId: "CUSDCFAKE00000000000000000000000000000000000000000" };
const FAKE_USDC_DEPS = { resolveUsdcAsset: async () => FAKE_USDC };
const getAccountStub = async (publicKey: string) => new Account(publicKey, "0");

async function authHeader(walletAddress: string): Promise<Record<string, string>> {
  const token = await sessionJwt(walletAddress);
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

/** Seeds a provider, a future slot, and a locked booking on it (mirrors
 * `app-me-bookings.test.ts`'s own shape: `holdSlot` for the real hold, then
 * `updateEscrowContractId`/`updateEscrowState` directly -- there is no
 * route that reaches a real Trustless Work API key in this test
 * environment). */
async function seedLockedBooking(
  result: Awaited<ReturnType<typeof openTestDatabase>>,
  options: { clientWalletAddress?: string; providerWalletAddress?: string; depositRateBps?: number } = {},
): Promise<{ bookingId: string; clientWalletAddress: string; providerWalletAddress: string }> {
  const clientWalletAddress = options.clientWalletAddress ?? Keypair.random().publicKey();
  const providerWalletAddress = options.providerWalletAddress ?? Keypair.random().publicKey();
  const providerProfileId = await seedProviderProfile(result, {
    isApproved: true,
    walletAddress: providerWalletAddress,
    priceAmount: "10000000",
    depositRateBps: options.depositRateBps ?? 2000,
  });
  const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
  await replaceFutureSlots(result.db, providerProfileId, [slotStartsAt]);
  const hold = await holdSlot(result.db, { providerProfileId, clientWalletAddress, slotStartsAt }, FAKE_USDC_DEPS);
  await updateEscrowContractId(result.db, hold.bookingId, "CFAKECONTRACT0000000000000000000000000000000000000");
  await updateEscrowState(result.db, hold.bookingId, "locked");
  return { bookingId: hold.bookingId, clientWalletAddress, providerWalletAddress };
}

function makeSwapFinder(sourceAmount: string, options: { sourceAsset?: Asset } = {}): SwapPathFinder {
  return async (request) => ({
    records: [{
      sourceAmount,
      destinationAmount: request.destinationAmount,
      path: [],
      ...(options.sourceAsset ? { sourceAsset: options.sourceAsset } : {}),
    }],
  });
}

const EUR_ISSUER = Keypair.random().publicKey();
const EUR = new Asset("EUR", EUR_ISSUER);

/** Horizon account fixture for the swap routes: plenty of native XLM plus an
 * issued asset with an open-offer selling liability. */
const SWAP_ACCOUNT: HorizonAccountBalances = {
  subentry_count: 1,
  balances: [
    { asset_type: "native", balance: "10000.0000000", selling_liabilities: "0.5000000" },
    { asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER, balance: "500.0000000", selling_liabilities: "50.0000000" },
  ],
};

type SwapDepsOption = NonNullable<NonNullable<Parameters<typeof createApp>[1]>["swapDeps"]>;

function swapDeps(overrides: Partial<SwapDepsOption> = {}): SwapDepsOption {
  return {
    findSwapPath: makeSwapFinder("20000000000"),
    resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset,
    getAccount: getAccountStub,
    loadAccount: async () => SWAP_ACCOUNT,
    ...overrides,
  };
}

async function swapHeaders(walletAddress: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  return {
    ...await authHeader(walletAddress),
    "x-pactly-assertion": await sessionAssertion(walletAddress),
    ...extra,
  };
}

test("POST /bookings/:id/balance/pay returns 200 with an unsigned XDR for the booking's own client", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub } });
    const response = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers: await authHeader(clientWalletAddress) });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { unsignedXdr: string };
    assert.ok(body.unsignedXdr.length > 0);
  } finally {
    closeDatabase(result);
  }
});

test("a repeated balance pay key replays the envelope without replacing the built hash", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    let accountLoads = 0;
    const app = createApp(result.db, {
      buildBalancePaymentDeps: {
        resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset,
        getAccount: async (publicKey) => new Account(publicKey, String(++accountLoads)),
      },
    });
    const path = `/bookings/${bookingId}/balance/pay`;
    const send = async () => app.request(path, {
      method: "POST",
      headers: { ...await authHeader(clientWalletAddress), "Idempotency-Key": "balance-pay-action" },
    });
    const first = await send();
    const firstBody = await first.text();
    const builtHash = (await getBookingById(result.db, bookingId))?.balancePaymentBuiltHash;
    assert.equal(first.status, 200);
    assert.ok(builtHash);

    // The authorization header is issued afresh for the retry; the wallet
    // identity, not the JWT bytes, is the idempotency scope.
    const replay = await send();
    assert.equal(replay.status, 200);
    assert.equal(await replay.text(), firstBody);
    assert.equal((await getBookingById(result.db, bookingId))?.balancePaymentBuiltHash, builtHash);
    assert.equal(accountLoads, 1);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/pay gives 404 for a wallet that is not this booking's client", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId } = await seedLockedBooking(result);
    const app = createApp(result.db, { buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub } });
    const response = await app.request(`/bookings/${bookingId}/balance/pay`, {
      method: "POST",
      headers: await authHeader(Keypair.random().publicKey()),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/pay gives 409 NOTHING_TO_PAY for a zero balance", async () => {
  const result = openTestDatabase();
  try {
    // A 100% deposit rate leaves a "0" balance (price - deposit).
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result, { depositRateBps: 10000 });
    const app = createApp(result.db, { buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub } });
    const response = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers: await authHeader(clientWalletAddress) });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "NOTHING_TO_PAY");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/pay gives 409 BOOKING_STATE when the booking is not locked", async () => {
  const result = openTestDatabase();
  try {
    const clientWalletAddress = Keypair.random().publicKey();
    const providerProfileId = await seedProviderProfile(result, { isApproved: true });
    const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
    await replaceFutureSlots(result.db, providerProfileId, [slotStartsAt]);
    const hold = await holdSlot(result.db, { providerProfileId, clientWalletAddress, slotStartsAt }, FAKE_USDC_DEPS);
    // Never locked -- escrowState stays null.
    const app = createApp(result.db, { buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub } });
    const response = await app.request(`/bookings/${hold.bookingId}/balance/pay`, { method: "POST", headers: await authHeader(clientWalletAddress) });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_STATE");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit gives 409 XDR_MISMATCH for a signed envelope that was never built for this booking's balance", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub } });
    const headers = await authHeader(clientWalletAddress);
    // A built hash must exist for `submit` to reach its own hash-match
    // check at all (otherwise it refuses `BOOKING_STATE` first, per the
    // review follow-up: "and a built hash exists").
    await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    const response = await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: "not-a-real-envelope" }),
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "XDR_MISMATCH");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit confirms paid_platform, and both GET /bookings/:id and GET /me/bookings carry the tx hash", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      submitBalancePaymentDeps: {
        sendTransaction: async () => ({ status: "PENDING", hash: "cafef00d" }) as rpc.Api.SendTransactionResponse,
        waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(clientWalletAddress);

    const payResponse = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    const { unsignedXdr } = (await payResponse.json()) as { unsignedXdr: string };

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 200);
    const submitBody = (await submitResponse.json()) as { txHash: string };
    assert.equal(submitBody.txHash, "cafef00d");

    const viewResponse = await app.request(`/bookings/${bookingId}`, { headers });
    const view = (await viewResponse.json()) as { balancePaymentTxHash: string | null };
    assert.equal(view.balancePaymentTxHash, "cafef00d");

    const listResponse = await app.request("/me/bookings", { headers });
    const listBody = (await listResponse.json()) as { bookings: Array<{ id: string; balanceState: string; balancePaymentTxHash: string | null }> };
    const item = listBody.bookings.find((b) => b.id === bookingId);
    assert.equal(item?.balanceState, "paid_platform");
    assert.equal(item?.balancePaymentTxHash, "cafef00d");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit's confirmed payment also shows up on GET /me/provider/bookings", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress, providerWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      submitBalancePaymentDeps: {
        sendTransaction: async () => ({ status: "PENDING", hash: "providerbeef" }) as rpc.Api.SendTransactionResponse,
        waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const clientHeaders = await authHeader(clientWalletAddress);
    const payResponse = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers: clientHeaders });
    const { unsignedXdr } = (await payResponse.json()) as { unsignedXdr: string };
    await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers: clientHeaders,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });

    const providerListResponse = await app.request("/me/provider/bookings", { headers: await authHeader(providerWalletAddress) });
    const body = (await providerListResponse.json()) as {
      bookings: Array<{ id: string; balanceState: string; balancePaymentTxHash: string | null }>;
    };
    const item = body.bookings.find((b) => b.id === bookingId);
    assert.equal(item?.balanceState, "paid_platform");
    assert.equal(item?.balancePaymentTxHash, "providerbeef");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/pay gives 503 PAYMENT_UNAVAILABLE when resolving the USDC asset fails", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: {
        resolveUsdcAsset: async () => {
          throw new Error("anchor unreachable");
        },
        getAccount: getAccountStub,
      },
    });
    const response = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers: await authHeader(clientWalletAddress) });
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_UNAVAILABLE");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/pay gives 503 PAYMENT_UNAVAILABLE when loading the client's account fails", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: {
        resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset,
        getAccount: async () => {
          throw new Error("RPC unreachable");
        },
      },
    });
    const response = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers: await authHeader(clientWalletAddress) });
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_UNAVAILABLE");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit gives 400 when signedXdr is missing", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db);
    const response = await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers: await authHeader(clientWalletAddress),
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "invalid_request");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit gives 404 for an unknown booking id", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await app.request(`/bookings/${"0".repeat(32)}/balance/submit`, {
      method: "POST",
      headers: await authHeader(Keypair.random().publicKey()),
      body: JSON.stringify({ signedXdr: "anything" }),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/mark-cash gives 404 for an unknown booking id", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await app.request(`/bookings/${"0".repeat(32)}/balance/mark-cash`, {
      method: "POST",
      headers: await authHeader(Keypair.random().publicKey()),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit gives 502 PAYMENT_FAILED once the ledger reports FAILED", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      submitBalancePaymentDeps: {
        sendTransaction: async () => ({ status: "PENDING", hash: "deadbeef" }) as rpc.Api.SendTransactionResponse,
        waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.FAILED }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(clientWalletAddress);
    const payResponse = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    const { unsignedXdr } = (await payResponse.json()) as { unsignedXdr: string };

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 502);
    const body = (await submitResponse.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_FAILED");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/submit gives 503 PAYMENT_UNAVAILABLE when the RPC endpoint is unreachable", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      submitBalancePaymentDeps: {
        sendTransaction: async () => {
          throw new Error("network unreachable");
        },
      },
    });
    const headers = await authHeader(clientWalletAddress);
    const payResponse = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    const { unsignedXdr } = (await payResponse.json()) as { unsignedXdr: string };

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 503);
    const body = (await submitResponse.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_UNAVAILABLE");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/mark-cash writes paid_cash for the booking's own provider", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, providerWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db);
    const response = await app.request(`/bookings/${bookingId}/balance/mark-cash`, {
      method: "POST",
      headers: await authHeader(providerWalletAddress),
    });
    assert.equal(response.status, 200);

    const providerListResponse = await app.request("/me/provider/bookings", { headers: await authHeader(providerWalletAddress) });
    const body = (await providerListResponse.json()) as { bookings: Array<{ id: string; balanceState: string }> };
    const item = body.bookings.find((b) => b.id === bookingId);
    assert.equal(item?.balanceState, "paid_cash");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/mark-cash gives 404 when the client calls it", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db);
    const response = await app.request(`/bookings/${bookingId}/balance/mark-cash`, {
      method: "POST",
      headers: await authHeader(clientWalletAddress),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/mark-cash gives 409 once the balance is already paid", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, providerWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db);
    const headers = await authHeader(providerWalletAddress);
    await app.request(`/bookings/${bookingId}/balance/mark-cash`, { method: "POST", headers });
    const response = await app.request(`/bookings/${bookingId}/balance/mark-cash`, { method: "POST", headers });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_STATE");
  } finally {
    closeDatabase(result);
  }
});

test("a timed-out balance submit is confirming, and the manual check-again route confirms it once", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    let unsignedXdr = "";
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      submitBalancePaymentDeps: {
        sendTransaction: async () => ({ status: "PENDING", hash: "timeoutbeef" }) as rpc.Api.SendTransactionResponse,
        waitForTransaction: async () => {
          throw new Error("timed out waiting for the network");
        },
      },
      reconcilePaymentDeps: {
        resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset,
        getTransaction: async () =>
          ({ status: rpc.Api.GetTransactionStatus.SUCCESS, envelopeXdr: unsignedXdr }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(clientWalletAddress);
    const payResponse = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    const payBody = (await payResponse.json()) as { unsignedXdr: string };
    unsignedXdr = payBody.unsignedXdr;
    const builtHash = (await getBookingById(result.db, bookingId))?.balancePaymentBuiltHash;
    assert.ok(builtHash);

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 503);
    assert.equal(((await submitResponse.json()) as { code: string }).code, "PAYMENT_UNAVAILABLE");

    const confirmingResponse = await app.request(`/bookings/${bookingId}`, { headers });
    const confirmingView = (await confirmingResponse.json()) as { balanceState: string };
    assert.equal(confirmingView.balanceState, "confirming");

    const reconcileResponse = await app.request(`/bookings/${bookingId}/balance/reconcile`, {
      method: "POST",
      headers,
    });
    assert.equal(reconcileResponse.status, 200);
    const reconciled = (await reconcileResponse.json()) as { balanceState: string; balancePaymentTxHash: string | null };
    assert.equal(reconciled.balanceState, "paid_platform");
    assert.equal(reconciled.balancePaymentTxHash, builtHash);
  } finally {
    closeDatabase(result);
  }
});

test("the manual balance check-again route uses the 15-second per-booking cool-down", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      reconcilePaymentDeps: {
        resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset,
        getTransaction: async () =>
          ({ status: rpc.Api.GetTransactionStatus.NOT_FOUND }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(clientWalletAddress);
    await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });

    const first = await app.request(`/bookings/${bookingId}/balance/reconcile`, { method: "POST", headers });
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { balanceState: string }).balanceState, "unpaid");

    const second = await app.request(`/bookings/${bookingId}/balance/reconcile`, { method: "POST", headers });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("retry-after"), "15");
    assert.equal(((await second.json()) as { code: string }).code, "RECONCILE_RATE_LIMITED");
  } finally {
    closeDatabase(result);
  }
});

test("a second balance pay inside the first envelope's time bounds is refused with PAYMENT_CONFIRMING", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
    });
    const headers = await authHeader(clientWalletAddress);
    const first = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    assert.equal(first.status, 200);
    const second = await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { code: string }).code, "PAYMENT_CONFIRMING");
  } finally {
    closeDatabase(result);
  }
});

test("the manual balance check-again route refuses a confirmed transaction with mismatched operations", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const wrong = new TransactionBuilder(new Account(clientWalletAddress, "0"), {
      fee: "100",
      networkPassphrase: config.stellarNetworkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination: Keypair.random().publicKey(),
          asset: new Asset(FAKE_USDC.code, FAKE_USDC.issuer),
          amount: "1.0000000",
        }),
      )
      .setTimeout(300)
      .build();
    const app = createApp(result.db, {
      buildBalancePaymentDeps: { resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset, getAccount: getAccountStub },
      reconcilePaymentDeps: {
        resolveUsdcAsset: FAKE_USDC_DEPS.resolveUsdcAsset,
        getTransaction: async () =>
          ({ status: rpc.Api.GetTransactionStatus.SUCCESS, envelopeXdr: wrong.toXDR() }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(clientWalletAddress);
    await app.request(`/bookings/${bookingId}/balance/pay`, { method: "POST", headers });
    const response = await app.request(`/bookings/${bookingId}/balance/reconcile`, { method: "POST", headers });
    assert.equal(response.status, 200);
    const view = (await response.json()) as { balanceState: string; balancePaymentTxHash: string | null };
    assert.equal(view.balanceState, "unpaid");
    assert.equal(view.balancePaymentTxHash, null);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap returns 200 with the quoted path and an unsigned self-directed XDR", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const response = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers: await swapHeaders(clientWalletAddress),
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      quote: { maxSendAmount: string; sourceAmount: string; destinationAmount: string; expiresAt: number };
      unsignedXdr: string;
    };
    assert.ok(body.unsignedXdr.length > 0);
    assert.match(body.quote.destinationAmount, /^\d+$/, "quoted destination amount is a positive integer string");
    assert.ok(BigInt(body.quote.destinationAmount) > 0n, "quoted destination amount is positive");
    assert.equal(body.quote.sourceAmount, "20000000000");
    assert.equal(body.quote.maxSendAmount, "20100000000");
    assert.ok(typeof body.quote.expiresAt === "number");

    // The stored quote and built-envelope hash survive on the booking.
    const row = await getBookingById(result.db, bookingId);
    assert.ok(row?.swapMaxSendAmount);
    assert.ok(row?.swapExpiresAt);
    assert.ok(row?.swapBuiltHash);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap requires a fresh passkey assertion", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const headers = await authHeader(clientWalletAddress);
    const response = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(response.status, 403);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "ASSERTION_REQUIRED");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap validates user asset input as a controlled 400, never a 500", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const headers = await swapHeaders(clientWalletAddress);
    for (const bad of [
      [{ code: "EUR", issuer: "not-a-stellar-address" }],
      [{ code: "TOOLONGASSETCODE", issuer: EUR_ISSUER }],
      ["EUR"],
    ]) {
      const response = await app.request(`/bookings/${bookingId}/balance/swap`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sourceAssets: bad }),
      });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      const body = (await response.json()) as { code: string };
      assert.equal(body.code, "INVALID_ASSET");
    }
    const notArray = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAssets: "EUR" }),
    });
    assert.equal(notArray.status, 400);
  } finally {
    closeDatabase(result);
  }
});

test("a repeated balance swap key replays the envelope without rebuilding", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    let accountLoads = 0;
    let finderCalls = 0;
    const app = createApp(result.db, {
      swapDeps: swapDeps({
        findSwapPath: async (request) => {
          finderCalls += 1;
          return { records: [{ sourceAmount: "20000000000", destinationAmount: request.destinationAmount, path: [] }] };
        },
        getAccount: async (publicKey: string) => new Account(publicKey, String(++accountLoads)),
      }),
    });
    const path = `/bookings/${bookingId}/balance/swap`;
    const send = async () => app.request(path, {
      method: "POST",
      headers: await swapHeaders(clientWalletAddress, { "Idempotency-Key": "balance-swap-action" }),
      body: JSON.stringify({ sourceAssets: [] }),
    });
    const first = await send();
    const firstBody = await first.text();
    assert.equal(first.status, 200);
    const replay = await send();
    assert.equal(replay.status, 200);
    assert.equal(await replay.text(), firstBody);
    assert.equal(accountLoads, 1);
    assert.equal(finderCalls, 1);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap never offers native XLM locked for the minimum reserve", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      swapDeps: swapDeps({
        // 3 XLM balance, 2 XLM reserve + 0.5 XLM selling liability -> 0.5 XLM
        // spendable. Quoting 2 XLM of native XLM cannot be covered.
        loadAccount: async () => ({
          subentry_count: 2,
          balances: [{ asset_type: "native", balance: "3.0000000", selling_liabilities: "0.5000000" }],
        }),
      }),
    });
    const response = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers: await swapHeaders(clientWalletAddress),
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_UNAVAILABLE");
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/balance/swap/convertible-assets lists spendable assets with the amount needed", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      swapDeps: swapDeps({
        findSwapPath: async (request) => ({
          records: [{
            // 20 EUR needed for the 100 USDC balance, quoted for the asset
            // being searched.
            sourceAmount: "200000000",
            destinationAmount: request.destinationAmount,
            path: [],
            sourceAsset: request.sourceAssets[0],
          }],
        }),
      }),
    });
    const response = await app.request(`/bookings/${bookingId}/balance/swap/convertible-assets`, {
      headers: await authHeader(clientWalletAddress),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      destinationAsset: { code: string; issuer: string };
      destinationAmount: string;
      assets: Array<{
        asset: { code: string; issuer: string | null; native: boolean };
        availableBalance: string;
        requiredAmount: string;
        maxSendAmount: string;
      }>;
    };
    assert.equal(body.destinationAsset.code, "USDC");
    assert.equal(body.destinationAsset.issuer, FAKE_USDC.issuer);
    assert.ok(BigInt(body.destinationAmount) > 0n);
    const nativeEntry = body.assets.find((entry) => entry.asset.code === "XLM");
    const eurEntry = body.assets.find((entry) => entry.asset.code === EUR.code);
    assert.ok(nativeEntry, "native XLM with spendable balance is listed");
    assert.equal(nativeEntry!.asset.native, true);
    assert.equal(nativeEntry!.availableBalance, "99980000000", "10,000 XLM - 1.5 XLM reserve - 0.5 XLM open offer");
    assert.ok(eurEntry, "issued EUR is listed");
    assert.equal(eurEntry!.asset.issuer, EUR_ISSUER);
    assert.equal(eurEntry!.availableBalance, "4500000000", "500 EUR - 50 EUR open offer");
    assert.equal(eurEntry!.requiredAmount, "200000000");
    assert.equal(eurEntry!.maxSendAmount, "201000000");
    assert.ok(!body.assets.some((entry) => entry.asset.code === "USDC"), "the destination USDC is never a source asset");
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/balance/swap/convertible-assets excludes reserve-locked native XLM and the sponsored zero-XLM case", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      swapDeps: swapDeps({
        loadAccount: async () => ({
          subentry_count: 1,
          num_sponsored: 1,
          balances: [
            // 2 XLM balance with a 2 XLM minimum reserve -> zero spendable.
            { asset_type: "native", balance: "2.0000000" },
            { asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER, balance: "100.0000000" },
          ],
        }),
        findSwapPath: async (request) => ({
          records: [{
            sourceAmount: "20000000",
            destinationAmount: request.destinationAmount,
            path: [],
            sourceAsset: request.sourceAssets[0],
          }],
        }),
      }),
    });
    const response = await app.request(`/bookings/${bookingId}/balance/swap/convertible-assets`, {
      headers: await authHeader(clientWalletAddress),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { assets: Array<{ asset: { code: string; native: boolean } }> };
    assert.ok(!body.assets.some((entry) => entry.asset.code === "XLM"), "reserve-locked XLM is never offered");
    assert.ok(body.assets.some((entry) => entry.asset.code === "EUR"));
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/balance/swap/convertible-assets returns 404 for a non-owner", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const missing = await app.request(`/bookings/${bookingId}/balance/swap/convertible-assets`, {
      headers: await authHeader(Keypair.random().publicKey()),
    });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap gives 503 PAYMENT_UNAVAILABLE when no path exists", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      swapDeps: swapDeps({ findSwapPath: async () => ({ records: [] }) }),
    });
    const response = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers: await swapHeaders(clientWalletAddress),
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_UNAVAILABLE");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap gives 404 for a wallet that is not this booking's client", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const other = Keypair.random().publicKey();
    const response = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers: await swapHeaders(other),
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap gives 409 BOOKING_STATE when the booking is not locked", async () => {
  const result = openTestDatabase();
  try {
    const clientWalletAddress = Keypair.random().publicKey();
    const providerProfileId = await seedProviderProfile(result, { isApproved: true });
    const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
    await replaceFutureSlots(result.db, providerProfileId, [slotStartsAt]);
    const hold = await holdSlot(result.db, { providerProfileId, clientWalletAddress, slotStartsAt }, FAKE_USDC_DEPS);
    // Never locked -- escrowState stays null.
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const response = await app.request(`/bookings/${hold.bookingId}/balance/swap`, {
      method: "POST",
      headers: await swapHeaders(clientWalletAddress),
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_STATE");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap/submit confirms the swap and leaves the balance unpaid", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      swapDeps: swapDeps(),
      submitSwapDeps: {
        sendTransaction: async () => ({ status: "PENDING", hash: "swapcafe" }) as rpc.Api.SendTransactionResponse,
        waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await swapHeaders(clientWalletAddress);
    const buildResponse = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(buildResponse.status, 200);
    const { unsignedXdr } = (await buildResponse.json()) as { unsignedXdr: string };

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/swap/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 200);
    const submitBody = (await submitResponse.json()) as { txHash: string };
    assert.equal(submitBody.txHash, "swapcafe");

    const row = await getBookingById(result.db, bookingId);
    // The swap pays the client's own account, so the provider is still owed.
    assert.equal(row?.balanceState, "unpaid");
    assert.equal(row?.balancePaymentTxHash, null);
    assert.equal(row?.swapBuiltHash, null, "spent quote is cleared");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap/submit fails without moving funds when the path is no longer available and clears the stale quote", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, {
      swapDeps: swapDeps(),
      submitSwapDeps: {
        sendTransaction: async () => ({ status: "PENDING", hash: "swapsdead" }) as rpc.Api.SendTransactionResponse,
        waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.FAILED }) as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await swapHeaders(clientWalletAddress);
    const buildResponse = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAssets: [] }),
    });
    const { unsignedXdr } = (await buildResponse.json()) as { unsignedXdr: string };

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/swap/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 502);
    const body = (await submitResponse.json()) as { code: string };
    assert.equal(body.code, "PAYMENT_FAILED");

    const row = await getBookingById(result.db, bookingId);
    assert.equal(row?.balanceState, "unpaid", "no funds moved and the balance is still unpaid");
    assert.equal(row?.swapBuiltHash, null, "stale quote cleared so the client can request a new one");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap/submit refuses an expired quote with 409 SWAP_QUOTE_EXPIRED", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps({ ttlSeconds: -10 }) });
    const headers = await swapHeaders(clientWalletAddress);
    const buildResponse = await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAssets: [] }),
    });
    assert.equal(buildResponse.status, 200);
    const { unsignedXdr } = (await buildResponse.json()) as { unsignedXdr: string };

    const submitResponse = await app.request(`/bookings/${bookingId}/balance/swap/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: unsignedXdr }),
    });
    assert.equal(submitResponse.status, 409);
    assert.equal(((await submitResponse.json()) as { code: string }).code, "SWAP_QUOTE_EXPIRED");
    const row = await getBookingById(result.db, bookingId);
    assert.equal(row?.balanceState, "unpaid");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap/submit refuses an envelope that was not the built swap with 409 XDR_MISMATCH", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const headers = await swapHeaders(clientWalletAddress);
    await app.request(`/bookings/${bookingId}/balance/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAssets: [] }),
    });
    const submitResponse = await app.request(`/bookings/${bookingId}/balance/swap/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: "not-the-built-envelope" }),
    });
    assert.equal(submitResponse.status, 409);
    assert.equal(((await submitResponse.json()) as { code: string }).code, "XDR_MISMATCH");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/balance/swap/submit returns 400 when signedXdr is missing", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedLockedBooking(result);
    const app = createApp(result.db, { swapDeps: swapDeps() });
    const response = await app.request(`/bookings/${bookingId}/balance/swap/submit`, {
      method: "POST",
      headers: await authHeader(clientWalletAddress),
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { code: string }).code, "invalid_request");
  } finally {
    closeDatabase(result);
  }
});
