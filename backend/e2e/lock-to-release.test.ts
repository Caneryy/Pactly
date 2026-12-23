/**
 * The native escrow path on a real network: a hold made through the app, a
 * deposit moved by `chain/client.ts`, and `escrow_state` as the event worker
 * reads it back. Run by `run.ts`, which provides the network.
 */
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Address, BASE_FEE, Contract, Keypair, nativeToScVal, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import { resolveUsdcAsset } from "../src/anchor/usdc.js";
import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import * as escrow from "../src/chain/client.js";
import { ChainContractError } from "../src/chain/errors.js";
import { runEventWorkerOnce } from "../src/chain/event-worker.js";
import { defaultFetchEvents } from "../src/chain/events.js";
import { createRpcServer } from "../src/chain/rpcServer.js";
import { config } from "../src/config.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { getBookingById, type BookingRow } from "../src/db/bookings.js";
import { closeDatabase, openTestDatabase, seedProviderProfile, type OpenDatabaseResult } from "../test/helpers.js";
import type { Fixture } from "./deploy.js";

const fixture = JSON.parse(readFileSync(process.env.PACTLY_E2E_FIXTURE!, "utf8")) as Fixture;
const client = Keypair.fromSecret(fixture.secrets.client);
const provider = Keypair.fromSecret(fixture.secrets.provider);
const admin = Keypair.fromSecret(fixture.secrets.admin);
const server = createRpcServer(fixture.rpcUrl);
const fetchEvents = defaultFetchEvents(server, fixture.contractId, fixture.startLedger);

let database: OpenDatabaseResult;
let app: ReturnType<typeof createApp>;
let providerProfileId: string;

before(async () => {
  database = openTestDatabase();
  app = createApp(database.db);
  providerProfileId = await seedProviderProfile(database, { walletAddress: provider.publicKey(), isApproved: true });
  // The anchor is the one part that is not on this network: a hold takes its
  // token from the anchor's toml, so this names the local one.
  const toml = `[[CURRENCIES]]\ncode="USDC"\nissuer="${fixture.tokenIssuer}"\n`;
  const usdc = await resolveUsdcAsset({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => toml }) });
  assert.equal(usdc.contractId, fixture.tokenId);
});

after(() => closeDatabase(database));

async function request(path: string, wallet: Keypair, body?: unknown) {
  const response = await app.request(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${await issuePactlyJwt(wallet.publicKey())}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return (await response.json()) as Record<string, unknown>;
}

async function balanceOf(address: string): Promise<bigint> {
  const call = new TransactionBuilder(await server.getAccount(admin.publicKey()), { fee: BASE_FEE, networkPassphrase: config.stellarNetworkPassphrase })
    .addOperation(new Contract(fixture.tokenId).call("balance", new Address(address).toScVal()))
    .setTimeout(30)
    .build();
  const simulation = await server.simulateTransaction(call);
  assert.ok(rpc.Api.isSimulationSuccess(simulation) && simulation.result);
  return scValToNative(simulation.result.retval) as bigint;
}

async function balances() {
  const [ofClient, ofProvider, ofContract] = await Promise.all([client.publicKey(), provider.publicKey(), fixture.contractId].map(balanceOf));
  return { client: ofClient!, provider: ofProvider!, contract: ofContract! };
}

/** `escrow_state` as the contract's own storage has it, read without events. */
async function storedState(bookingId: string): Promise<string> {
  const key = xdr.ScVal.scvVec([nativeToScVal("Booking", { type: "symbol" }), nativeToScVal(Buffer.from(bookingId, "hex"), { type: "bytes" })]);
  const entry = await server.getContractData(fixture.contractId, key, rpc.Durability.Persistent);
  assert.ok(entry.val.type === "contractData");
  const { state } = scValToNative(entry.val.contractData.val) as { state: number };
  return ["locked", "released", "refunded"][state] ?? `unknown state ${state}`;
}

/** When the newest ledger closed, in UTC epoch seconds. Every transaction
 * lookup answers this, also one for a transaction that does not exist. */
async function networkTime(): Promise<number> {
  return Number((await server.getTransaction("0".repeat(64))).latestLedgerCloseTime);
}

/** Runs the event worker until it has seen the change, then checks that the
 * database and the contract's storage tell the same story. */
async function assertEscrowState(bookingId: string, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await runEventWorkerOnce({ db: database.db, fetchEvents });
    assert.equal(result.anomalies, 0);
    if ((await getBookingById(database.db, bookingId))?.escrowState === expected) break;
    await delay(500);
  }
  assert.equal((await getBookingById(database.db, bookingId))?.escrowState, expected);
  assert.equal(await storedState(bookingId), expected);
}

/** Holds a slot through the app and locks its deposit on the network. */
async function lockedBooking(options: { startsInSeconds: number; cancellationWindowHours: number }): Promise<BookingRow> {
  database.sqlite.prepare("UPDATE provider_profiles SET cancellation_window_hours = ?").run(options.cancellationWindowHours);
  const slotStartsAt = Math.floor(Date.now() / 1000) + options.startsInSeconds;
  await replaceFutureSlots(database.db, providerProfileId, [slotStartsAt]);
  const hold = await request("/bookings/hold", client, { providerId: providerProfileId, slotStartsAt });
  const booking = (await getBookingById(database.db, hold.bookingId as string))!;
  assert.equal(booking.tokenAddress, fixture.tokenId);
  assert.equal(booking.escrowState, null);

  const start = await balances();
  await escrow.createBooking(
    {
      bookingId: booking.id,
      professional: provider.publicKey(),
      client: client.publicKey(),
      payer: client.publicKey(),
      token: booking.tokenAddress,
      amount: booking.depositAmount,
      cancelDeadline: booking.cancelDeadline,
    },
    client,
  );
  const deposit = BigInt(booking.depositAmount);
  assert.deepEqual(await balances(), { ...start, client: start.client - deposit, contract: start.contract + deposit });
  await assertEscrowState(booking.id, "locked");
  return booking;
}

test("a deposit is locked and then released to the provider", async () => {
  const booking = await lockedBooking({ startsInSeconds: 48 * 3600, cancellationWindowHours: 24 });
  const deposit = BigInt(booking.depositAmount);
  const locked = await balances();

  // The deposit is the client's until they say otherwise.
  await assert.rejects(escrow.release(booking.id, provider));
  assert.deepEqual(await balances(), locked);

  await escrow.release(booking.id, client);
  assert.deepEqual(await balances(), { ...locked, provider: locked.provider + deposit, contract: locked.contract - deposit });
  await assertEscrowState(booking.id, "released");
  assert.equal((await request(`/bookings/${booking.id}`, client)).escrowState, "released");

  await assert.rejects(escrow.release(booking.id, client), ChainContractError);
});

test("a client who cancels inside the window gets the whole deposit back", async () => {
  const start = await balances();
  const booking = await lockedBooking({ startsInSeconds: 48 * 3600, cancellationWindowHours: 24 });
  await escrow.cancelByClient(booking.id, client);
  assert.deepEqual(await balances(), start);
  await assertEscrowState(booking.id, "refunded");
});

test("a provider who cancels returns the whole deposit", async () => {
  const start = await balances();
  const booking = await lockedBooking({ startsInSeconds: 48 * 3600, cancellationWindowHours: 24 });
  await escrow.cancelByProfessional(booking.id, provider);
  assert.deepEqual(await balances(), start);
  await assertEscrowState(booking.id, "refunded");
});

test("a no-show can be claimed once the appointment has passed, and not before", async () => {
  const start = await balances();
  // The network's clock cannot be moved, so the appointment is moments away.
  const booking = await lockedBooking({ startsInSeconds: 45, cancellationWindowHours: 0 });
  await assert.rejects(escrow.claimNoShow(booking.id, provider), ChainContractError);

  const deadline = Date.now() + 120_000;
  while ((await networkTime()) <= booking.cancelDeadline) {
    assert.ok(Date.now() < deadline, "the network's clock did not reach the appointment");
    await delay(1_000);
  }
  await escrow.claimNoShow(booking.id, provider);
  const deposit = BigInt(booking.depositAmount);
  assert.deepEqual(await balances(), { ...start, client: start.client - deposit, provider: start.provider + deposit });
  await assertEscrowState(booking.id, "released");
});

test("reading every event again from the start changes nothing", async () => {
  const before = database.sqlite.prepare("SELECT id, escrow_state FROM bookings ORDER BY id").all();
  database.sqlite.exec("DELETE FROM event_worker_state");
  const result = await runEventWorkerOnce({ db: database.db, fetchEvents });
  assert.equal(result.applied, 0);
  assert.ok(result.duplicates >= 8);
  assert.deepEqual(database.sqlite.prepare("SELECT id, escrow_state FROM bookings ORDER BY id").all(), before);
});

test("a dispute is resolved with a split", { skip: "the contract has no dispute path yet (#209, open as #289)" }, () => {});
test("the same flow through the native escrow adapter", { skip: "the adapter does not exist yet (#220)" }, () => {});
