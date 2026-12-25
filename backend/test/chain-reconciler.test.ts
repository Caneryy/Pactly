/**
 * Native reconciler against injected contract-storage reads: a matching
 * booking, each field mismatch, storage-before-event and event-before-storage,
 * and an unknown booking.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { runNativeReconcilerOnce, type OnChainNativeBooking, type ReadNativeBookings } from "../src/chain/reconciler.js";
import { processEvent } from "../src/chain/event-worker.js";
import { getBookingById, updateEscrowContractId } from "../src/db/bookings.js";
import { getProcessedEvent } from "../src/db/processedEvents.js";
import { getProviderProfileById } from "../src/db/providerProfiles.js";
import { closeDatabase, fakeChainEvent, openTestDatabase, seedBooking, seedProviderProfile } from "./helpers.js";

const NATIVE_CONTRACT = "CNATIVECONTRACT";

async function seedNative(result: ReturnType<typeof openTestDatabase>) {
  const providerProfileId = await seedProviderProfile(result);
  const bookingId = await seedBooking(result, { providerProfileId });
  await updateEscrowContractId(result.db, bookingId, NATIVE_CONTRACT);
  const booking = await getBookingById(result.db, bookingId);
  const profile = await getProviderProfileById(result.db, providerProfileId);
  if (!booking || !profile) throw new Error("seed failed");
  const chain: OnChainNativeBooking = {
    client: booking.clientWalletAddress,
    professional: profile.walletAddress,
    token: booking.tokenAddress,
    amount: booking.depositAmount,
    cancelDeadline: booking.cancelDeadline,
    state: "Locked",
  };
  return { bookingId, booking, chain };
}

function reader(chain: OnChainNativeBooking | undefined, status: "found" | "missing" = "found"): ReadNativeBookings {
  return async (ids) =>
    new Map(
      ids.map((id) => [
        id,
        status === "missing" || !chain ? { status: "missing" as const } : { status: "found" as const, booking: chain },
      ]),
    );
}

test("a matching booking applies the on-chain state and records the reconcile time", async () => {
  const result = openTestDatabase();
  try {
    const seeded = await seedNative(result);
    const summary = await runNativeReconcilerOnce({
      db: result.db,
      nativeContractId: NATIVE_CONTRACT,
      readBookings: reader(seeded.chain),
      now: 1_700_000_000,
    });
    assert.equal(summary.applied, 1);
    const booking = await getBookingById(result.db, seeded.bookingId);
    assert.equal(booking?.escrowState, "locked");
    assert.equal(booking?.escrowReconciledAt, 1_700_000_000);
    assert.ok(await getProcessedEvent(result.db, seeded.bookingId, "locked"));
  } finally {
    closeDatabase(result);
  }
});

for (const field of ["client", "professional", "token", "amount", "deadline"] as const) {
  test(`a ${field} mismatch is reported and leaves escrow state unchanged`, async () => {
    const result = openTestDatabase();
    try {
      const seeded = await seedNative(result);
      const chain = { ...seeded.chain };
      if (field === "client") chain.client = "GOTHERCLIENT";
      if (field === "professional") chain.professional = "GOTHERPRO";
      if (field === "token") chain.token = "COTHERTOKEN";
      if (field === "amount") chain.amount = "1";
      if (field === "deadline") chain.cancelDeadline = seeded.chain.cancelDeadline + 1;
      const logs: string[] = [];
      const summary = await runNativeReconcilerOnce({
        db: result.db,
        nativeContractId: NATIVE_CONTRACT,
        readBookings: reader(chain),
        log: (message) => logs.push(message),
      });
      assert.equal(summary.anomalies, 1);
      assert.equal(summary.applied, 0);
      assert.equal((await getBookingById(result.db, seeded.bookingId))?.escrowState, null);
      assert.ok(logs.some((message) => message.includes(field)));
    } finally {
      closeDatabase(result);
    }
  });
}

test("storage read before the event applies once, and the later event is a duplicate", async () => {
  const result = openTestDatabase();
  try {
    const seeded = await seedNative(result);
    await runNativeReconcilerOnce({
      db: result.db,
      nativeContractId: NATIVE_CONTRACT,
      readBookings: reader(seeded.chain),
    });
    const outcome = await processEvent(
      result.db,
      fakeChainEvent({ bookingId: seeded.bookingId, eventType: "locked" }),
    );
    assert.equal(outcome, "duplicate");
    assert.equal((await getBookingById(result.db, seeded.bookingId))?.escrowState, "locked");
  } finally {
    closeDatabase(result);
  }
});

test("the event before the storage read leaves the later storage read unchanged", async () => {
  const result = openTestDatabase();
  try {
    const seeded = await seedNative(result);
    const outcome = await processEvent(
      result.db,
      fakeChainEvent({ bookingId: seeded.bookingId, eventType: "locked" }),
    );
    assert.equal(outcome, "applied");
    const summary = await runNativeReconcilerOnce({
      db: result.db,
      nativeContractId: NATIVE_CONTRACT,
      readBookings: reader(seeded.chain),
    });
    assert.equal(summary.applied, 0);
    assert.equal(summary.unchanged, 1);
    assert.equal((await getBookingById(result.db, seeded.bookingId))?.escrowState, "locked");
  } finally {
    closeDatabase(result);
  }
});

test("a booking the contract does not know is an anomaly and state is left unchanged", async () => {
  const result = openTestDatabase();
  try {
    const seeded = await seedNative(result);
    const summary = await runNativeReconcilerOnce({
      db: result.db,
      nativeContractId: NATIVE_CONTRACT,
      readBookings: reader(undefined, "missing"),
      log: () => undefined,
    });
    assert.equal(summary.anomalies, 1);
    assert.equal((await getBookingById(result.db, seeded.bookingId))?.escrowState, null);
  } finally {
    closeDatabase(result);
  }
});
