/**
 * Story 2.4's local-currency deposit routes, driven through Hono's
 * `app.request(...)`. Every network call is faked; nothing here reaches
 * `tr-mock-anchor.fly.dev`. Covers the I/O matrix's HTTP-boundary rows.
 */
import "./testConfigEnv.js";
import { sessionJwt } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Keypair, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { resetSep38CacheForTests } from "../src/anchor/sep38.js";
import { resetUsdcAssetCacheForTests } from "../src/anchor/usdc.js";
import type { AnchorFetchLike } from "../src/anchor/http.js";
import { upsertAnchorJwt } from "../src/db/anchorJwts.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { holdSlot } from "../src/services/booking.js";
import { pollAnchorTransfersOnce } from "../src/services/anchorPoller.js";
import { getBookingById } from "../src/db/bookings.js";
import { closeDatabase, openTestDatabase, seedProviderProfile } from "./helpers.js";

const NETWORK = "Test SDF Network ; September 2015";
const HOME = "tr-mock-anchor.fly.dev";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const SELL_ASSET = `stellar:USDC:${USDC_ISSUER}`;
const WEB_AUTH = `https://${HOME}/auth`;

const FAKE_USDC_DEPS = { resolveUsdcAsset: async () => ({ contractId: "CUSDCFAKE00000000000000000000000000000000000000000" }) };

function tomlFor(signingKey: string): string {
  return `
WEB_AUTH_ENDPOINT="${WEB_AUTH}"
SIGNING_KEY="${signingKey}"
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

function fakeJwt(sub: string, expiresInSeconds = 86_400): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub, iat: now, exp: now + expiresInSeconds })).toString("base64url");
  return `${header}.${payload}.unsigned`;
}

const DEPOSIT_OPEN_BODY = {
  id: "dep-1",
  how: "Bank transfer",
  eta: 3600,
  instructions: {
    organization: { value: "Mock Bank", description: "Bank" },
    iban: { value: "TR000000000000000000000000", description: "IBAN" },
    reference: { value: "PACT-1", description: "Reference" },
  },
  extra_info: { message: "Use the reference exactly." },
  amount_in: "97.51",
};

function transactionBody(status: string) {
  return {
    transaction: {
      id: "dep-1",
      status,
      more_info_url: `https://${HOME}/sep6/tx/dep-1`,
      amount_in: "97.51",
      amount_in_asset: "iso4217:TRY",
      ...(status === "completed"
        ? {
            amount_out: "2.0000000",
            amount_fee: "0.0500000",
            amount_out_asset: `stellar:USDC:${USDC_ISSUER}`,
            amount_fee_asset: `stellar:USDC:${USDC_ISSUER}`,
          }
        : {}),
      instructions: DEPOSIT_OPEN_BODY.instructions,
    },
  };
}

interface RouterState {
  depositCalls: number;
  simulateCalls: number;
  lastDepositAmount?: string;
  minAmount?: string;
  maxAmount?: string;
  depositStatus?: number;
  depositBody?: unknown;
  txStatus: string;
  txFail?: boolean;
  sep12CustomerStatus?: string;
  sep12CustomerFields?: any[];
  sep12CustomerExisting?: any;
  sep12SubmitCalls?: any[];
  sep12PutStatus?: string;
}

function makeRouter(anchorServer: Keypair, state: RouterState): AnchorFetchLike {
  const toml = tomlFor(anchorServer.publicKey());
  return async (url, init) => {
    const parsed = new URL(url);
    const json = (status: number, body: unknown) => ({
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    });

    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => toml };
    }
    if (parsed.pathname === "/sep38/info") {
      return json(200, { assets: [{ asset: SELL_ASSET }, { asset: "iso4217:TRY" }] });
    }
    if (parsed.pathname === "/sep38/price") {
      return json(200, { buy_amount: "97.51" });
    }
    if (parsed.pathname === "/sep6/info") {
      const usdc: Record<string, unknown> = { enabled: true, authentication_required: true };
      if (state.minAmount) usdc.min_amount = state.minAmount;
      if (state.maxAmount) usdc.max_amount = state.maxAmount;
      return json(200, { deposit: { USDC: usdc } });
    }
    if (parsed.pathname === "/sep12/customer") {
      if (init?.method === "PUT") {
        const body = init.body ? JSON.parse(init.body) : undefined;
        state.sep12SubmitCalls = state.sep12SubmitCalls ?? [];
        const { account, ...fields } = body ?? {};
        state.sep12SubmitCalls.push({ account, fields, raw: body });
        state.sep12CustomerStatus = state.sep12PutStatus ?? "ACCEPTED";
        return json(200, { status: state.sep12CustomerStatus });
      }
      return json(200, {
        status: state.sep12CustomerStatus ?? "ACCEPTED",
        fields: state.sep12CustomerFields ?? [],
        existing: state.sep12CustomerExisting ?? {},
      });
    }
    if (parsed.pathname === "/sep6/deposit") {
      state.depositCalls += 1;
      const amount = parsed.searchParams.get("amount") ?? "";
      state.lastDepositAmount = amount;
      if (/\.\d{3,}/.test(amount)) {
        return json(400, { error: "amount supports at most 2 decimal places" });
      }
      return json(state.depositStatus ?? 200, state.depositBody ?? DEPOSIT_OPEN_BODY);
    }
    if (parsed.pathname === "/sep6/transaction") {
      if (state.txFail) {
        return json(503, { error: "down" });
      }
      return json(200, transactionBody(state.txStatus));
    }
    if (parsed.pathname.endsWith("/simulate-bank-transfer")) {
      state.simulateCalls += 1;
      if (state.txStatus === "completed") {
        return json(409, { error: "This deposit already received its bank transfer" });
      }
      state.txStatus = "completed";
      return json(200, { ok: true });
    }
    if (parsed.pathname === "/auth" && (!init?.method || init.method === "GET")) {
      const account = parsed.searchParams.get("account") ?? "";
      const challenge = WebAuth.buildChallengeTx(anchorServer, account, HOME, 300, NETWORK, parsed.host);
      return json(200, { transaction: challenge, network_passphrase: NETWORK });
    }
    if (parsed.pathname === "/auth" && init?.method === "POST") {
      return json(200, { token: fakeJwt("posted") });
    }
    throw new Error(`unexpected URL in test: ${url}`);
  };
}

async function authHeader(walletAddress: string): Promise<Record<string, string>> {
  const token = await sessionJwt(walletAddress);
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function seedHeldBooking(result: ReturnType<typeof openTestDatabase>, clientWalletAddress: string) {
  const providerProfileId = await seedProviderProfile(result, {
    isApproved: true,
    priceAmount: "10000000",
    depositRateBps: 2000,
  });
  const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
  await replaceFutureSlots(result.db, providerProfileId, [slotStartsAt]);
  return holdSlot(result.db, { providerProfileId, clientWalletAddress, slotStartsAt }, FAKE_USDC_DEPS);
}

function resetCaches(): void {
  resetSep38CacheForTests();
  resetUsdcAssetCacheForTests();
}

test("POST /bookings/:id/anchor/challenge reuses a still-valid stored JWT", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    let fetchCalls = 0;
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error("must not hit the anchor");
        },
      },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/anchor/challenge`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { authenticated: boolean };
    assert.equal(body.authenticated, true);
    assert.equal(fetchCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/anchor/challenge returns an unsigned XDR when no JWT is cached", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, { localDepositDeps: { fetchImpl: makeRouter(anchorServer, state) } });
    const response = await app.request(`/bookings/${hold.bookingId}/anchor/challenge`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { authenticated: boolean; unsignedXdr?: string };
    assert.equal(body.authenticated, false);
    assert.ok(body.unsignedXdr && body.unsignedXdr.length > 0);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/anchor/verify stores the JWT so a later challenge is reused", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const wallet = Keypair.random();
    const hold = await seedHeldBooking(result, wallet.publicKey());
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    const fetchImpl = makeRouter(anchorServer, state);
    const app = createApp(result.db, { localDepositDeps: { fetchImpl } });
    const challenge = await app.request(`/bookings/${hold.bookingId}/anchor/challenge`, {
      method: "POST",
      headers: await authHeader(wallet.publicKey()),
    });
    const { unsignedXdr } = (await challenge.json()) as { unsignedXdr: string };
    const tx = TransactionBuilder.fromXDR(unsignedXdr, NETWORK);
    tx.sign(wallet);
    const verify = await app.request(`/bookings/${hold.bookingId}/anchor/verify`, {
      method: "POST",
      headers: await authHeader(wallet.publicKey()),
      body: JSON.stringify({ signedXdr: tx.toXDR() }),
    });
    assert.equal(verify.status, 200);
    const again = await app.request(`/bookings/${hold.bookingId}/anchor/challenge`, {
      method: "POST",
      headers: await authHeader(wallet.publicKey()),
    });
    const body = (await again.json()) as { authenticated: boolean };
    assert.equal(body.authenticated, true);
  } finally {
    closeDatabase(result);
  }
});

test("a stranger gets 404 BOOKING_NOT_FOUND on every local-deposit route", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const hold = await seedHeldBooking(result, Keypair.random().publicKey());
    const app = createApp(result.db);
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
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

test("POST /bookings/:id/deposit/local returns bank details for an authenticated client with a trustline", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl: makeRouter(anchorServer, state), hasTrustline: async () => true },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      status: string;
      statusLabel: string;
      bankDetails: { iban?: string; reference?: string };
      sandbox: boolean;
    };
    assert.equal(body.status, "waiting");
    assert.equal(body.statusLabel, "Waiting for your transfer");
    assert.equal(body.bankDetails.iban, "TR000000000000000000000000");
    assert.equal(body.bankDetails.reference, "PACT-1");
    assert.equal(body.sandbox, true);
    assert.equal(state.depositCalls, 1);
    assert.equal(state.lastDepositAmount, "97.51");

    const again = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(again.status, 200);
    assert.equal(state.depositCalls, 1, "an already-open deposit is reused");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local refuses an amount outside advertised limits before opening", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = {
      depositCalls: 0,
      simulateCalls: 0,
      txStatus: "pending_user_transfer_start",
      minAmount: "500.00",
      maxAmount: "3000.00",
    };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl: makeRouter(anchorServer, state), hasTrustline: async () => true },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string; details: { min: string; max: string; currency: string } };
    assert.equal(body.code, "AMOUNT_OUT_OF_RANGE");
    assert.equal(body.details.min, "500.00");
    assert.equal(body.details.max, "3000.00");
    assert.equal(body.details.currency, "TRY");
    assert.equal(state.depositCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local returns needsTrustline when the wallet has no USDC", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeRouter(anchorServer, state),
        hasTrustline: async () => false,
        buildTrustline: { getAccount: async (publicKey) => new Account(publicKey, "0") },
      },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { needsTrustline: boolean; unsignedXdr: string };
    assert.equal(body.needsTrustline, true);
    assert.ok(body.unsignedXdr.length > 0);
    assert.equal(state.depositCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/deposit/local reads stored state and the runner poll updates it", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 120_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    let nowMs = Date.now();
    const fetchImpl = makeRouter(anchorServer, state);
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl, hasTrustline: async () => true, now: () => nowMs },
    });
    await app.request(`/bookings/${hold.bookingId}/deposit/local`, { method: "POST", headers: await authHeader(client) });
    nowMs += 20_000;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => nowMs });
    const pending = await app.request(`/bookings/${hold.bookingId}/deposit/local`, { headers: await authHeader(client) });
    assert.equal(pending.status, 200);
    const pendingBody = (await pending.json()) as { status: string; holdExpiresAt: number };
    assert.equal(pendingBody.status, "waiting");
    const afterPending = await getBookingById(result.db, hold.bookingId);
    assert.ok((afterPending?.holdExpiresAt ?? 0) > Math.floor(nowMs / 1000));

    state.txStatus = "pending_anchor";
    nowMs += 20_000;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => nowMs });
    const paying = await app.request(`/bookings/${hold.bookingId}/deposit/local`, { headers: await authHeader(client) });
    const payingBody = (await paying.json()) as { status: string; statusLabel: string };
    assert.equal(payingBody.status, "paying");
    assert.equal(payingBody.statusLabel, "Paying into your wallet");

    state.txStatus = "completed";
    nowMs += 20_000;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => nowMs });
    const done = await app.request(`/bookings/${hold.bookingId}/deposit/local`, { headers: await authHeader(client) });
    const doneBody = (await done.json()) as {
      status: string;
      statusLabel: string;
      amountIn?: string;
      amountOut?: string;
      amountFee?: string;
      amountInAsset?: string;
      amountOutAsset?: string;
    };
    assert.equal(doneBody.status, "received");
    assert.equal(doneBody.statusLabel, "Money received");
    assert.equal(doneBody.amountIn, "97.51");
    assert.equal(doneBody.amountOut, "2.0000000");
    assert.equal(doneBody.amountFee, "0.0500000");
    assert.equal(doneBody.amountInAsset, "iso4217:TRY");
    assert.equal(doneBody.amountOutAsset, `stellar:USDC:${USDC_ISSUER}`);
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/deposit/local makes no anchor call", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    let calls = 0;
    const inner = makeRouter(anchorServer, state);
    const fetchImpl: AnchorFetchLike = async (url, init) => {
      calls += 1;
      return inner(url, init);
    };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl, hasTrustline: async () => true },
    });
    await app.request(`/bookings/${hold.bookingId}/deposit/local`, { method: "POST", headers: await authHeader(client) });
    const before = calls;
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, { headers: await authHeader(client) });
    assert.equal(response.status, 200);
    assert.equal(calls, before);
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/deposit/local returns the last stored status when the anchor is unreachable", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl: makeRouter(anchorServer, state), hasTrustline: async () => true },
    });
    await app.request(`/bookings/${hold.bookingId}/deposit/local`, { method: "POST", headers: await authHeader(client) });
    state.txFail = true;
    await pollAnchorTransfersOnce(result.db, {
      fetchImpl: makeRouter(anchorServer, state),
      now: () => Date.now() + 20_000,
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, { headers: await authHeader(client) });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { status: string };
    assert.equal(body.status, "waiting");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/simulate completes the sandbox transfer", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_anchor" };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl: makeRouter(anchorServer, state), hasTrustline: async () => true },
    });
    await app.request(`/bookings/${hold.bookingId}/deposit/local`, { method: "POST", headers: await authHeader(client) });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local/simulate`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { status: string; statusLabel: string };
    assert.equal(state.simulateCalls, 1);
    assert.equal(body.status, "received");
    assert.equal(body.statusLabel, "Money received");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/simulate treats an already-applied sandbox transfer as success", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = { depositCalls: 0, simulateCalls: 0, txStatus: "pending_anchor" };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl: makeRouter(anchorServer, state), hasTrustline: async () => true },
    });
    await app.request(`/bookings/${hold.bookingId}/deposit/local`, { method: "POST", headers: await authHeader(client) });
    const first = await app.request(`/bookings/${hold.bookingId}/deposit/local/simulate`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(first.status, 200);
    const second = await app.request(`/bookings/${hold.bookingId}/deposit/local/simulate`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(second.status, 200);
    const body = (await second.json()) as { status: string; statusLabel: string };
    assert.equal(state.simulateCalls, 2);
    assert.equal(body.status, "received");
    assert.equal(body.statusLabel, "Money received");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local returns 401 ANCHOR_AUTH_REQUIRED without a stored JWT", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    const app = createApp(result.db, { localDepositDeps: { hasTrustline: async () => true } });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 401);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "ANCHOR_AUTH_REQUIRED");
  } finally {
    closeDatabase(result);
  }
});

// ---------------------------------------------------------------------------
// Issue #254: SEP-24 interactive deposit as a second rail.
// ---------------------------------------------------------------------------

interface Sep24RouterState extends RouterState {
  interactiveCalls: number;
  sep6Calls: number;
}

function makeSep24Router(
  anchorServer: Keypair,
  state: Sep24RouterState,
  advertised: { sep6?: boolean; sep24?: boolean },
): AnchorFetchLike {
  const toml = `
WEB_AUTH_ENDPOINT="${WEB_AUTH}"
SIGNING_KEY="${anchorServer.publicKey()}"
${advertised.sep6 ? `TRANSFER_SERVER="https://${HOME}/sep6"` : ""}
${advertised.sep24 ? `TRANSFER_SERVER_SEP0024="https://${HOME}/sep24"` : ""}
KYC_SERVER="https://${HOME}/sep12"
ANCHOR_QUOTE_SERVER="https://${HOME}/sep38"

[[CURRENCIES]]
code="USDC"
issuer="${USDC_ISSUER}"

[[CURRENCIES]]
code="TRY"
display_decimals=2
`;
  return async (url, init) => {
    const parsed = new URL(url);
    const json = (status: number, body: unknown) => ({
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    });
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => toml };
    }
    if (parsed.pathname === "/sep38/info") {
      return json(200, { assets: [{ asset: SELL_ASSET }, { asset: "iso4217:TRY" }] });
    }
    if (parsed.pathname === "/sep38/price") {
      return json(200, { buy_amount: "97.51" });
    }
    if (parsed.pathname === "/sep12/customer") {
      return json(200, { status: "ACCEPTED" });
    }
    if (parsed.pathname === "/sep6/info") {
      return json(200, { deposit: { USDC: { enabled: true } } });
    }
    if (parsed.pathname === "/sep6/deposit") {
      state.sep6Calls += 1;
      return json(200, DEPOSIT_OPEN_BODY);
    }
    if (parsed.pathname === "/sep6/transaction") {
      return json(200, transactionBody(state.txStatus));
    }
    if (parsed.pathname === "/sep24/info") {
      return json(200, { deposit: { USDC: { enabled: true } } });
    }
    if (parsed.pathname === "/sep24/transactions/deposit/interactive") {
      state.interactiveCalls += 1;
      if (init?.method !== "POST" || !init.headers?.authorization?.startsWith("Bearer ")) {
        return json(401, { error: "unauthorized" });
      }
      return json(200, {
        type: "interactive_customer_info_needed",
        url: `https://${HOME}/sep24/page/dep-24`,
        id: "dep-24",
      });
    }
    if (parsed.pathname === "/sep24/transaction") {
      return json(200, {
        transaction: {
          id: parsed.searchParams.get("id") ?? "dep-24",
          status: state.txStatus,
          more_info_url: `https://${HOME}/sep24/tx/dep-24`,
          amount_in: "97.51",
          amount_in_asset: "iso4217:TRY",
        },
      });
    }
    if (parsed.pathname === "/auth" && (!init?.method || init.method === "GET")) {
      const account = parsed.searchParams.get("account") ?? "";
      const challenge = WebAuth.buildChallengeTx(anchorServer, account, HOME, 300, NETWORK, parsed.host);
      return json(200, { transaction: challenge, network_passphrase: NETWORK });
    }
    if (parsed.pathname === "/auth" && init?.method === "POST") {
      return json(200, { token: fakeJwt("posted") });
    }
    throw new Error(`unexpected URL in test: ${url}`);
  };
}

test("POST /bookings/:id/deposit/local picks SEP-24 when the anchor only advertises the interactive server", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const state: Sep24RouterState = { depositCalls: 0, simulateCalls: 0, interactiveCalls: 0, sep6Calls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl: makeSep24Router(Keypair.random(), state, { sep24: true }), hasTrustline: async () => true },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      rail: string;
      status: string;
      interactiveUrl?: string;
      holdExpiresAt: number;
    };
    assert.equal(body.rail, "sep24");
    assert.equal(body.status, "waiting");
    assert.equal(body.interactiveUrl, `https://${HOME}/sep24/page/dep-24`);
    assert.equal(state.interactiveCalls, 1);
    assert.equal(state.sep6Calls, 0);
    const stored = await getBookingById(result.db, hold.bookingId);
    assert.equal(stored?.anchorDepositId, "dep-24");
    assert.equal(stored?.anchorDepositRail, "sep24");
    assert.ok((body.holdExpiresAt ?? 0) > Math.floor(Date.now() / 1000));
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local prefers SEP-6 when the anchor advertises both rails", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const state: Sep24RouterState = { depositCalls: 0, simulateCalls: 0, interactiveCalls: 0, sep6Calls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeSep24Router(Keypair.random(), state, { sep6: true, sep24: true }),
        hasTrustline: async () => true,
      },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { rail: string; bankDetails: { iban?: string } };
    assert.equal(body.rail, "sep6");
    assert.equal(body.bankDetails.iban, "TR000000000000000000000000");
    assert.equal(state.sep6Calls, 1);
    assert.equal(state.interactiveCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/interactive opens and stores the interactive rail", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const state: Sep24RouterState = { depositCalls: 0, simulateCalls: 0, interactiveCalls: 0, sep6Calls: 0, txStatus: "pending_user_transfer_start" };
    const fetchImpl = makeSep24Router(Keypair.random(), state, { sep6: true, sep24: true });
    const app = createApp(result.db, {
      localDepositDeps: { fetchImpl, hasTrustline: async () => true },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local/interactive`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { rail: string; interactiveUrl?: string };
    assert.equal(body.rail, "sep24");
    assert.equal(body.interactiveUrl, `https://${HOME}/sep24/page/dep-24`);
    assert.equal(state.interactiveCalls, 1);
    assert.equal(state.sep6Calls, 0);
    const stored = await getBookingById(result.db, hold.bookingId);
    assert.equal(stored?.anchorDepositId, "dep-24");
    assert.equal(stored?.anchorDepositRail, "sep24");

    // The runner polls the SEP-24 endpoint for this rail and extends the hold.
    state.txStatus = "pending_anchor";
    const nowMs = Date.now() + 20_000;
    await pollAnchorTransfersOnce(result.db, { fetchImpl, now: () => nowMs });
    const after = await getBookingById(result.db, hold.bookingId);
    assert.equal(after?.anchorDepositStatus, "pending_anchor");
    assert.ok((after?.holdExpiresAt ?? 0) > Math.floor(nowMs / 1000));
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/interactive leaves an existing SEP-6 transfer in progress alone", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const state: Sep24RouterState = { depositCalls: 0, simulateCalls: 0, interactiveCalls: 0, sep6Calls: 0, txStatus: "pending_user_transfer_start" };
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeSep24Router(Keypair.random(), state, { sep6: true, sep24: true }),
        hasTrustline: async () => true,
      },
    });
    const opened = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(opened.status, 200);
    const interactive = await app.request(`/bookings/${hold.bookingId}/deposit/local/interactive`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(interactive.status, 200);
    const body = (await interactive.json()) as { rail: string };
    assert.equal(body.rail, "sep6");
    assert.equal(state.sep6Calls, 1);
    assert.equal(state.interactiveCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

// ---------------------------------------------------------------------------
// Issue #258: SEP-12 identity fields for local-currency deposits.
// ---------------------------------------------------------------------------

test("POST /bookings/:id/deposit/local/identity pauses when NEEDS_INFO, then resumes on approve", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = {
      depositCalls: 0,
      simulateCalls: 0,
      txStatus: "pending_user_transfer_start",
      sep12CustomerStatus: "NEEDS_INFO",
      sep12CustomerFields: [{ id: "full_name", type: "text", description: "Full name", required: true }],
      sep12CustomerExisting: {},
      sep12SubmitCalls: [],
    };
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeRouter(anchorServer, state),
        hasTrustline: async () => true,
      },
    });

    // First open: anchor needs identity info, returns 409 with fields.
    const identity = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
      method: "POST",
      headers: await authHeader(client),
    });
    assert.equal(identity.status, 409);
    const identityBody = (await identity.json()) as {
      needsIdentity: boolean;
      fields: Array<{ id: string; type: string; description: string; required: boolean }>;
      existing: Record<string, unknown>;
    };
    assert.ok(identityBody.needsIdentity);
    assert.equal(identityBody.fields.length, 1);
    assert.equal(identityBody.fields[0]!.id, "full_name");
    assert.equal(state.depositCalls, 0);

    // Submit the field: anchor approves, deposit opens.
    const submitted = await app.request(`/bookings/${hold.bookingId}/deposit/local/identity`, {
      method: "POST",
      headers: { ...await authHeader(client), "content-type": "application/json" },
      body: JSON.stringify({ fields: { full_name: "Jane Doe" } }),
    });
    assert.equal(submitted.status, 200);
    const submittedBody = (await submitted.json()) as { status: string; statusLabel: string };
    assert.equal(submittedBody.status, "waiting");
    assert.equal(submittedBody.statusLabel, "Waiting for your transfer");

    // The submit call was recorded.
    assert.equal(state.sep12SubmitCalls!.length, 1);
    assert.equal(state.sep12SubmitCalls![0].fields.full_name, "Jane Doe");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/identity never opens a second transfer or skips the trustline check", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = {
      depositCalls: 0,
      simulateCalls: 0,
      txStatus: "pending_user_transfer_start",
      sep12CustomerStatus: "NEEDS_INFO",
      sep12CustomerFields: [{ id: "full_name", type: "text", description: "Full name", required: true }],
      sep12CustomerExisting: {},
      sep12SubmitCalls: [],
    };
    let trustline = false;
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeRouter(anchorServer, state),
        hasTrustline: async () => trustline,
        buildTrustline: { getAccount: async (publicKey) => new Account(publicKey, "0") },
      },
    });
    const submit = async () =>
      app.request(`/bookings/${hold.bookingId}/deposit/local/identity`, {
        method: "POST",
        headers: { ...(await authHeader(client)), "content-type": "application/json" },
        body: JSON.stringify({ fields: { full_name: "Jane Doe" } }),
      });

    // No trustline yet: the identity submit must not open a transfer.
    const noTrustline = await submit();
    assert.equal(noTrustline.status, 200);
    assert.equal(((await noTrustline.json()) as { needsTrustline?: boolean }).needsTrustline, true);
    assert.equal(state.depositCalls, 0);

    // With the trustline the transfer opens once...
    trustline = true;
    state.sep12CustomerStatus = "NEEDS_INFO";
    const first = await submit();
    assert.equal(first.status, 200);
    assert.equal(state.depositCalls, 1);

    // ...and a repeated identity submit returns it instead of opening another.
    state.sep12CustomerStatus = "NEEDS_INFO";
    const second = await submit();
    assert.equal(second.status, 200);
    assert.equal(state.depositCalls, 1);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/identity returns 404 for a wallet that is not this booking's client", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const hold = await seedHeldBooking(result, Keypair.random().publicKey());
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeRouter(Keypair.random(), { depositCalls: 0, simulateCalls: 0, txStatus: "pending_user_transfer_start", sep12CustomerStatus: "ACCEPTED", sep12CustomerFields: [], sep12CustomerExisting: {}, sep12SubmitCalls: [] }),
        hasTrustline: async () => true,
      },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local/identity`, {
      method: "POST",
      headers: { ...await authHeader(Keypair.random().publicKey()), "content-type": "application/json" },
      body: JSON.stringify({ fields: {} }),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "BOOKING_NOT_FOUND");
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/deposit/local/identity returns NEEDS_INFO fields before deposit", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const anchorServer = Keypair.random();
    const state: RouterState = {
      depositCalls: 0,
      simulateCalls: 0,
      txStatus: "pending_user_transfer_start",
      sep12CustomerStatus: "NEEDS_INFO",
      sep12CustomerFields: [{ id: "id_scan", type: "binary", description: "ID scan", required: true }],
      sep12CustomerExisting: {},
      sep12SubmitCalls: [],
    };
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeRouter(anchorServer, state),
        hasTrustline: async () => true,
      },
    });

    const identity = await app.request(`/bookings/${hold.bookingId}/deposit/local/identity`, {
      method: "GET",
      headers: await authHeader(client),
    });
    assert.equal(identity.status, 200);
    const identityBody = (await identity.json()) as {
      status: string;
      fields: Array<{ id: string; type: string; description: string; required: boolean }>;
      existing: Record<string, unknown>;
    };
    assert.equal(identityBody.status, "NEEDS_INFO");
    assert.equal(identityBody.fields.length, 1);
    assert.equal(identityBody.fields[0]!.type, "binary");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local opens only for ACCEPTED SEP-12, never PENDING/PROCESSING/REJECTED/unknown", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const cases: Array<{ status: string; putStatus?: string }> = [
      { status: "PROCESSING" },
      { status: "PENDING", putStatus: "PENDING" },
      { status: "MYSTERY", putStatus: "MYSTERY" },
      { status: "REJECTED" },
    ];
    for (const scenario of cases) {
      const state: RouterState = {
        depositCalls: 0,
        simulateCalls: 0,
        txStatus: "pending_user_transfer_start",
        sep12CustomerStatus: scenario.status,
        sep12PutStatus: scenario.putStatus,
        sep12CustomerFields: [],
        sep12CustomerExisting: {},
        sep12SubmitCalls: [],
      };
      const app = createApp(result.db, {
        localDepositDeps: {
          fetchImpl: makeRouter(Keypair.random(), state),
          hasTrustline: async () => true,
        },
      });
      const response = await app.request(`/bookings/${hold.bookingId}/deposit/local`, {
        method: "POST",
        headers: await authHeader(client),
      });
      assert.equal(response.status, 502, `${scenario.status} must not open a deposit`);
      const body = (await response.json()) as { code: string };
      assert.equal(body.code, "ANCHOR_KYC_FAILED");
      assert.equal(state.depositCalls, 0);
    }
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/local/identity rejects reserved field overrides before the anchor PUT", async () => {
  resetCaches();
  const result = openTestDatabase();
  try {
    const client = Keypair.random().publicKey();
    const hold = await seedHeldBooking(result, client);
    await upsertAnchorJwt(result.db, { walletAddress: client, jwt: fakeJwt(client), expiresAt: Date.now() + 60_000, updatedAt: Date.now() });
    const state: RouterState = {
      depositCalls: 0,
      simulateCalls: 0,
      txStatus: "pending_user_transfer_start",
      sep12CustomerStatus: "NEEDS_INFO",
      sep12CustomerFields: [{ id: "full_name", type: "text", description: "Full name", required: true, max_length: 20 }],
      sep12CustomerExisting: {},
      sep12SubmitCalls: [],
    };
    const app = createApp(result.db, {
      localDepositDeps: {
        fetchImpl: makeRouter(Keypair.random(), state),
        hasTrustline: async () => true,
      },
    });
    const response = await app.request(`/bookings/${hold.bookingId}/deposit/local/identity`, {
      method: "POST",
      headers: { ...await authHeader(client), "content-type": "application/json" },
      body: JSON.stringify({ fields: { account: "attacker", full_name: "Jane Doe" } }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "INVALID_IDENTITY_FIELDS");
    assert.equal(state.sep12SubmitCalls!.length, 0);
  } finally {
    closeDatabase(result);
  }
});
