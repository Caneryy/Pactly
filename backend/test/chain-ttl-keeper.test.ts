/**
 * TTL keeper decisions, driven through injected ledger-entry reads.
 * An entry far from expiry is left alone, one inside the margin is
 * extended, an archived one is restored first, a failing booking does
 * not block the next, and a terminal booking is skipped.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { resetTtlKeeperBackoff, runTtlKeeperOnce, type LedgerEntryObservation } from "../src/chain/ttl-keeper.js";
import { getBookingById, updateEscrowState } from "../src/db/bookings.js";
import { closeDatabase, openTestDatabase, seedBooking } from "./helpers.js";

const LATEST = 1_000;
const MARGIN = 100;

function observation(liveUntilLedger: number | undefined, archived = false): LedgerEntryObservation {
  return liveUntilLedger === undefined ? { archived: true } : { liveUntilLedger, archived };
}

async function lockBooking(result: ReturnType<typeof openTestDatabase>): Promise<string> {
  const bookingId = await seedBooking(result);
  await updateEscrowState(result.db, bookingId, "locked");
  return bookingId;
}

test("an entry far from expiry is left alone", async () => {
  resetTtlKeeperBackoff();
  const result = openTestDatabase();
  try {
    const bookingId = await lockBooking(result);
    let extended = 0;
    const summary = await runTtlKeeperOnce({
      db: result.db,
      marginLedgers: MARGIN,
      batchSize: 10,
      ceiling: 10,
      readEntries: async (ids) => ({
        latestLedger: LATEST,
        instance: observation(LATEST + 10_000),
        bookings: new Map(ids.map((id) => [id, observation(LATEST + 10_000)])),
      }),
      restoreEntry: async () => {
        throw new Error("restore should not run");
      },
      extendBooking: async () => {
        extended += 1;
        return "hash";
      },
      extendInstance: async () => {
        extended += 1;
        return "instance";
      },
    });
    assert.equal(extended, 0);
    assert.equal(summary.extended, 0);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowLiveUntil, LATEST + 10_000);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowEntryArchived, false);
  } finally {
    closeDatabase(result);
  }
});

test("an entry inside the margin is extended", async () => {
  resetTtlKeeperBackoff();
  const result = openTestDatabase();
  try {
    const bookingId = await lockBooking(result);
    const extended: string[] = [];
    await runTtlKeeperOnce({
      db: result.db,
      marginLedgers: MARGIN,
      batchSize: 10,
      ceiling: 10,
      readEntries: async (ids) => ({
        latestLedger: LATEST,
        instance: observation(LATEST + 10_000),
        bookings: new Map(ids.map((id) => [id, observation(LATEST + 10)])),
      }),
      restoreEntry: async () => {
        throw new Error("restore should not run");
      },
      extendBooking: async (id) => {
        extended.push(id);
        return "extend-hash";
      },
      extendInstance: async () => "instance",
    });
    assert.deepEqual(extended, [bookingId]);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowExtendTxHash, "extend-hash");
  } finally {
    closeDatabase(result);
  }
});

test("an archived entry is restored before it is extended", async () => {
  resetTtlKeeperBackoff();
  const result = openTestDatabase();
  try {
    const bookingId = await lockBooking(result);
    const order: string[] = [];
    await runTtlKeeperOnce({
      db: result.db,
      marginLedgers: MARGIN,
      batchSize: 10,
      ceiling: 10,
      readEntries: async (ids) => ({
        latestLedger: LATEST,
        instance: observation(LATEST + 10_000),
        bookings: new Map(ids.map((id) => [id, observation(undefined)])),
      }),
      restoreEntry: async (id) => {
        order.push(`restore:${id}`);
      },
      extendBooking: async (id) => {
        order.push(`extend:${id}`);
        return "extend-hash";
      },
      extendInstance: async () => "instance",
    });
    assert.deepEqual(order, [`restore:${bookingId}`, `extend:${bookingId}`]);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowEntryArchived, false);
  } finally {
    closeDatabase(result);
  }
});

test("a failing booking does not block the next", async () => {
  resetTtlKeeperBackoff();
  const result = openTestDatabase();
  try {
    const first = await lockBooking(result);
    const second = await lockBooking(result);
    const extended: string[] = [];
    const summary = await runTtlKeeperOnce({
      db: result.db,
      marginLedgers: MARGIN,
      batchSize: 10,
      ceiling: 10,
      readEntries: async (ids) => ({
        latestLedger: LATEST,
        instance: observation(LATEST + 10_000),
        bookings: new Map(ids.map((id) => [id, observation(LATEST + 5)])),
      }),
      restoreEntry: async () => undefined,
      extendBooking: async (id) => {
        if (id === first || (extended.length === 0 && id !== second)) {
          // Fail whichever id the ordered query returns first.
        }
        extended.push(id);
        if (extended.length === 1) throw new Error("ops account has no funds");
        return "ok-hash";
      },
      extendInstance: async () => "instance",
      log: () => undefined,
    });
    assert.equal(summary.failed, 1);
    assert.equal(summary.extended, 1);
    assert.equal(extended.length, 2);
  } finally {
    closeDatabase(result);
  }
});

test("a terminal booking is skipped", async () => {
  resetTtlKeeperBackoff();
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    await updateEscrowState(result.db, bookingId, "released");
    let reads = 0;
    const summary = await runTtlKeeperOnce({
      db: result.db,
      marginLedgers: MARGIN,
      batchSize: 10,
      ceiling: 10,
      readEntries: async (ids) => {
        reads += 1;
        assert.deepEqual(ids, []);
        return {
          latestLedger: LATEST,
          instance: observation(LATEST + 10_000),
          bookings: new Map(),
        };
      },
      restoreEntry: async () => {
        throw new Error("restore should not run");
      },
      extendBooking: async () => {
        throw new Error("extend should not run");
      },
      extendInstance: async () => "instance",
    });
    assert.equal(reads, 1);
    assert.equal(summary.examined, 0);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowExtendTxHash, null);
  } finally {
    closeDatabase(result);
  }
});
