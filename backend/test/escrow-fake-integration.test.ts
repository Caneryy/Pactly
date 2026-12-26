/**
 * The booking services, the real `@trustless-work/escrow-js` client and the
 * real reconciler, driven over HTTP against the stateful fake in
 * `fakeTrustlessWork/`. Nothing here overrides an escrow function.
 */
import "./testConfigEnv.js";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";

import { config } from "../src/config.js";
import { getBookingById } from "../src/db/bookings.js";
import { createEscrowAdapter } from "../src/escrow/trustless-work/client.js";
import { EscrowApiError, EscrowRequestError } from "../src/escrow/trustless-work/errors.js";
import { fetchOwnedEscrows, getEscrowLifecycle, realListEscrows, runReconcilerOnce } from "../src/escrow/trustless-work/reconciler.js";
import type { EscrowAdapter, UnsignedTransaction } from "../src/escrow/interface.js";
import {
  approveAppointment,
  completeAppointment,
  fundDeposit,
  lockDeposit,
  openDispute,
  releaseDeposit,
  resolveBookingDispute,
  submitSignedTransaction,
  type SubmitRole,
} from "../src/services/booking.js";
import { startFakeTrustlessWork, type FakeTrustlessWork } from "./fakeTrustlessWork/server.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile, USDC_READY_WALLET_DEPS, type OpenDatabaseResult } from "./helpers.js";

const API_KEY = "test-key";
/** Wallet readiness is read from the anchor and Horizon, not from Trustless Work. */
const READY = { usdcTrustline: USDC_READY_WALLET_DEPS };
const platform = Keypair.random();
const provider = Keypair.random();
const client = Keypair.random();
const token = StrKey.encodeContract(randomBytes(32));

let fake: FakeTrustlessWork;
let adapter: EscrowAdapter;
let listEscrows: ReturnType<typeof realListEscrows>;

function connection(overrides: { apiUrl?: string; apiKey?: string; timeoutMs?: number } = {}) {
  return { apiUrl: fake.url, apiKey: API_KEY, platformId: "pactly", platformAddress: platform.publicKey(), ...overrides };
}

before(async () => {
  fake = await startFakeTrustlessWork({ networkPassphrase: Networks.TESTNET, apiKey: API_KEY });
  adapter = createEscrowAdapter(connection());
  listEscrows = realListEscrows(connection());
});

after(() => fake.close());

beforeEach(() => {
  fake.calls.length = 0;
});

function sign(unsignedXdr: string, signer: Keypair): string {
  const envelope = TransactionBuilder.fromXDR(unsignedXdr, Networks.TESTNET);
  envelope.sign(signer);
  return envelope.toXDR();
}

const deployInput = (overrides: { amount?: string } = {}) => ({
  bookingId: randomBytes(16).toString("hex"),
  clientAddress: client.publicKey(),
  providerAddress: provider.publicKey(),
  tokenAddress: token,
  assetSymbol: "USDC",
  amount: "15000000",
  title: "Consultation",
  description: "Deposit",
  ...overrides,
});

async function send(built: Promise<UnsignedTransaction>, signer: Keypair) {
  return adapter.submit(sign((await built).unsignedXdr, signer));
}

/** A deployed escrow holding its full deposit. */
async function fundedEscrow(amount = "15000000"): Promise<string> {
  const deployed = await adapter.deploy(deployInput({ amount }));
  await adapter.submit(sign(deployed.unsignedXdr, client));
  await send(adapter.fund({ contractId: deployed.contractId, clientAddress: client.publicKey(), amount }), client);
  return deployed.contractId;
}

async function readEscrow(contractId: string) {
  const [row] = await fetchOwnedEscrows(listEscrows, [contractId]);
  assert.ok(row);
  return row;
}

const refusedWith = (code: string) => (error: unknown) => error instanceof EscrowApiError && error.code === code;

/** Drives one booking through the services, exactly as the routes do. */
async function openBookingFlow(result: OpenDatabaseResult) {
  const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
  const providerProfileId = await seedProviderProfile(result, { walletAddress: provider.publicKey() });
  const bookingId = await seedBooking(result, {
    providerProfileId,
    clientWalletAddress: client.publicKey(),
    tokenAddress: token,
    depositAmount: "15000000",
    slotStartsAt,
  });
  const anomalies: string[] = [];

  return {
    bookingId,
    slotStartsAt,
    submit: (built: UnsignedTransaction, signer: Keypair, role: SubmitRole, now?: number) =>
      submitSignedTransaction(result.db, bookingId, sign(built.unsignedXdr, signer), role, adapter, now),
    /** One reconciler pass, then what the booking says about itself. */
    async reconciled() {
      await runReconcilerOnce({
        db: result.db,
        listEscrows,
        platformAddress: platform.publicKey(),
        log: (message) => {
          if (message.includes(" anomaly:")) anomalies.push(message);
        },
      });
      assert.deepEqual(anomalies, []);
      const booking = await getBookingById(result.db, bookingId);
      const lifecycle = await getEscrowLifecycle(result.db, bookingId);
      return { state: booking?.escrowState, action: lifecycle?.action, outcome: lifecycle?.outcome };
    },
    async lock() {
      const deploy = await lockDeposit(result.db, bookingId, adapter, READY);
      assert.equal(deploy.deployed, false);
      if (deploy.deployed) return;
      await this.submit(deploy, client, "client");
      assert.equal((await this.reconciled()).state, null, "a deployed but unfunded escrow is not locked");
      await this.submit(await fundDeposit(result.db, bookingId, adapter), client, "client");
      assert.deepEqual(await this.reconciled(), { state: "locked", action: "funded", outcome: undefined });
    },
  };
}

test("a booking goes from lock through complete and approve to release", async () => {
  const result = openTestDatabase();
  try {
    const flow = await openBookingFlow(result);
    await flow.lock();

    await flow.submit(await completeAppointment(result.db, flow.bookingId, provider.publicKey(), adapter), provider, "provider");
    assert.deepEqual(await flow.reconciled(), { state: "locked", action: "completed", outcome: undefined });

    await flow.submit(await approveAppointment(result.db, flow.bookingId, client.publicKey(), adapter), client, "client");
    assert.deepEqual(await flow.reconciled(), { state: "locked", action: "approved", outcome: undefined });

    const release = await releaseDeposit(result.db, flow.bookingId, provider.publicKey(), adapter);
    assert.ok("unsignedXdr" in release);
    await flow.submit(release, provider, "provider");
    assert.deepEqual(await flow.reconciled(), { state: "released", action: "released", outcome: undefined });
  } finally {
    closeDatabase(result);
  }
});

for (const [outcome, state] of [
  ["refund-client", "refunded"],
  ["pay-provider", "released"],
] as const) {
  test(`a dispute resolved as ${outcome} leaves the booking ${state}`, async () => {
    const result = openTestDatabase();
    try {
      const flow = await openBookingFlow(result);
      await flow.lock();

      const afterStart = flow.slotStartsAt + 60;
      const dispute = await openDispute(result.db, flow.bookingId, client.publicKey(), "disagreement", adapter, afterStart);
      await flow.submit(dispute, client, "client", afterStart);
      assert.deepEqual(await flow.reconciled(), { state: "locked", action: "disputed", outcome: undefined });

      const resolution = await resolveBookingDispute(result.db, flow.bookingId, outcome, adapter);
      await flow.submit(resolution, platform, "resolver", afterStart);
      assert.deepEqual(await flow.reconciled(), { state, action: "resolved", outcome });
    } finally {
      closeDatabase(result);
    }
  });
}

test("building changes nothing; the ledger sequence rises with every submitted change", async () => {
  const deployed = await adapter.deploy(deployInput());
  assert.deepEqual(await fetchOwnedEscrows(listEscrows, [deployed.contractId]), []);
  await assert.rejects(
    adapter.fund({ contractId: deployed.contractId, clientAddress: client.publicKey(), amount: "15000000" }),
    refusedWith("ESCROW_NOT_FOUND"),
  );

  await adapter.submit(sign(deployed.unsignedXdr, client));
  const created = await readEscrow(deployed.contractId);
  const fund = await adapter.fund({ contractId: deployed.contractId, clientAddress: client.publicKey(), amount: "15000000" });
  assert.deepEqual(await readEscrow(deployed.contractId), created);

  await adapter.submit(sign(fund.unsignedXdr, client));
  const funded = await readEscrow(deployed.contractId);
  assert.ok(BigInt(funded.lastLedgerSeq) > BigInt(created.lastLedgerSeq));
  assert.equal(funded.balance, "1.5");
});

test("the smallest unit survives the trip through decimal numbers", async () => {
  const row = await readEscrow(await fundedEscrow("12345678901"));
  assert.equal(row.balance, "1234.5678901");
});

test("an amount sent as an integer string is refused", async () => {
  const contractId = await fundedEscrow();
  const response = await fetch(`${fake.url}/escrow/single-release/v2/fund`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": API_KEY },
    body: JSON.stringify({ contractId, signer: client.publicKey(), amount: "15000000" }),
  });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code: string }).code, "VALIDATION_ERROR");
});

test("out-of-order actions and wrong roles are refused with the service's own codes", async () => {
  const contractId = await fundedEscrow();
  const providerAddress = provider.publicKey();
  const clientAddress = client.publicKey();

  await assert.rejects(adapter.release({ contractId, providerAddress }), refusedWith("ESCROW_NOT_COMPLETED"));
  await assert.rejects(
    adapter.release({ contractId, providerAddress: clientAddress }),
    refusedWith("ESCROW_ONLY_RELEASE_SIGNER_CAN_RELEASE"),
  );
  await assert.rejects(
    adapter.approve({ contractId, clientAddress: providerAddress }),
    refusedWith("ESCROW_UNAUTHORIZED_APPROVER"),
  );
  await assert.rejects(
    adapter.resolveDispute({ contractId, distributions: [{ address: clientAddress, amount: "15000000" }] }),
    refusedWith("ESCROW_NOT_IN_DISPUTE"),
  );

  await send(adapter.startDispute({ contractId, signerAddress: clientAddress, reason: "disagreement" }), client);
  await assert.rejects(
    adapter.startDispute({ contractId, signerAddress: providerAddress, reason: "disagreement" }),
    refusedWith("ESCROW_ALREADY_IN_DISPUTE"),
  );
  await assert.rejects(adapter.approve({ contractId, clientAddress }), refusedWith("ESCROW_OPENED_FOR_DISPUTE_RESOLUTION"));
});

test("a resolve must hand out exactly the balance, and may split it", async () => {
  const contractId = await fundedEscrow();
  await send(adapter.startDispute({ contractId, signerAddress: client.publicKey(), reason: "disagreement" }), client);
  const split = (clientShare: string) =>
    adapter.resolveDispute({
      contractId,
      distributions: [
        { address: client.publicKey(), amount: clientShare },
        { address: provider.publicKey(), amount: "5000000" },
      ],
    });

  await assert.rejects(split("9999999"), refusedWith("ESCROW_DISTRIBUTIONS_MUST_EQUAL_BALANCE"));
  await assert.rejects(split("10000001"), refusedWith("ESCROW_DISTRIBUTIONS_MUST_EQUAL_BALANCE"));
  await send(split("10000000"), platform);
  assert.equal((await readEscrow(contractId)).balance, "0");
});

test("a transaction must be signed by the address it was built for", async () => {
  const deployed = await adapter.deploy(deployInput());
  await assert.rejects(adapter.submit(deployed.unsignedXdr), refusedWith("BAD_REQUEST"));
  await assert.rejects(adapter.submit(sign(deployed.unsignedXdr, provider)), refusedWith("BAD_REQUEST"));
  assert.deepEqual(await fetchOwnedEscrows(listEscrows, [deployed.contractId]), []);
});

test("of two competing actions submitted together, exactly one is applied", async () => {
  const contractId = await fundedEscrow();
  await send(adapter.approve({ contractId, clientAddress: client.publicKey() }), client);
  // Both are legal when built.
  const release = await adapter.release({ contractId, providerAddress: provider.publicKey() });
  const dispute = await adapter.startDispute({ contractId, signerAddress: client.publicKey(), reason: "disagreement" });

  const outcomes = await Promise.allSettled([
    adapter.submit(sign(release.unsignedXdr, provider)),
    adapter.submit(sign(dispute.unsignedXdr, client)),
  ]);
  assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);

  const row = await readEscrow(contractId);
  assert.equal(row.status, outcomes[0]?.status === "fulfilled" ? "released" : "disputed");
});

test("listing follows every page and leaves out escrows nobody asked for", async () => {
  const contractIds = [await fundedEscrow(), await fundedEscrow(), await fundedEscrow()];
  await fundedEscrow();
  const onePerPage: typeof listEscrows = (params) => listEscrows({ ...params, limit: 1 });
  const rows = await fetchOwnedEscrows(onePerPage, contractIds);
  assert.deepEqual(rows.map((row) => row.contractId), contractIds);
});

test("a base URL with a trailing slash works, and a wrong path prefix is not mistaken for a refusal", async () => {
  await createEscrowAdapter(connection({ apiUrl: `${fake.url}/` })).deploy(deployInput());
  await assert.rejects(
    createEscrowAdapter(connection({ apiUrl: `${fake.url}/v1` })).deploy(deployInput()),
    (error: unknown) => error instanceof EscrowRequestError && error.message.includes("404"),
  );
});

test("a rejected key, a 5xx, an unreadable body and a timeout each surface as the right error", async () => {
  await assert.rejects(
    createEscrowAdapter(connection({ apiKey: "wrong" })).deploy(deployInput()),
    refusedWith("AUTH_INVALID_CREDENTIAL"),
  );
  fake.failNext("deploy", { kind: "auth" });
  await assert.rejects(adapter.deploy(deployInput()), refusedWith("AUTH_INVALID_CREDENTIAL"));

  fake.failNext("deploy", { kind: "status", status: 503 });
  await assert.rejects(
    adapter.deploy(deployInput()),
    (error: unknown) => error instanceof EscrowRequestError && error.message.includes("503"),
  );

  fake.failNext("list-escrows", { kind: "malformed" });
  await assert.rejects(fetchOwnedEscrows(listEscrows, [token]));

  fake.failNext("deploy", { kind: "latency", ms: 2_000 });
  await assert.rejects(createEscrowAdapter(connection({ timeoutMs: 50 })).deploy(deployInput()), EscrowRequestError);

  await adapter.deploy(deployInput());
});

test("a fund whose answer is lost is counted once when the client submits it again", async () => {
  const result = openTestDatabase();
  try {
    const flow = await openBookingFlow(result);
    const deploy = await lockDeposit(result.db, flow.bookingId, adapter, READY);
    assert.ok(!deploy.deployed);
    await flow.submit(deploy, client, "client");
    const fund = await fundDeposit(result.db, flow.bookingId, adapter);

    fake.failNext("send-transaction", { kind: "status", status: 502, afterApplying: true });
    await assert.rejects(flow.submit(fund, client, "client"), EscrowRequestError);
    await flow.submit(fund, client, "client");

    assert.equal((await readEscrow(deploy.contractId)).balance, "1.5");
    assert.equal((await flow.reconciled()).state, "locked");
  } finally {
    closeDatabase(result);
  }
});

test("a reconciler pass that hits a 5xx changes nothing, and the next pass catches up", async () => {
  const result = openTestDatabase();
  try {
    const flow = await openBookingFlow(result);
    const deploy = await lockDeposit(result.db, flow.bookingId, adapter, READY);
    assert.ok(!deploy.deployed);
    await flow.submit(deploy, client, "client");
    await flow.submit(await fundDeposit(result.db, flow.bookingId, adapter), client, "client");

    // A single 5xx is retried. Fail every attempt of this pass so the reconcile still rejects.
    fake.failNext("list-escrows", { kind: "status", status: 500 }, 1 + config.trustlessWorkReadRetries);
    await assert.rejects(flow.reconciled(), EscrowRequestError);
    assert.equal((await getBookingById(result.db, flow.bookingId))?.escrowState, null);
    assert.equal((await flow.reconciled()).state, "locked");
  } finally {
    closeDatabase(result);
  }
});

test("the fake refuses to start on any network but the test network", async () => {
  await assert.rejects(startFakeTrustlessWork({ networkPassphrase: Networks.PUBLIC, apiKey: API_KEY }), /test network/);
});
