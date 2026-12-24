/**
 * The escrow re-index command, driven through injected event and
 * contract-read functions -- never a live RPC. Covers a clean rebuild from
 * an empty processed-events table, a dry run, a resumed run, and the
 * snapshot fallback for a ledger range older than the retention window.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { runReindex, parseReindexArgs, REINDEX_USAGE, main } from "../src/chain/reindex.js";
import { getBookingById } from "../src/db/bookings.js";
import { getCursor, setCursor } from "../src/db/cursor.js";
import { getProcessedEvent } from "../src/db/processedEvents.js";
import { getReindexProgress, setReindexProgress } from "../src/db/reindexProgress.js";
import type { FetchEvents } from "../src/chain/events.js";
import type { OnChainBooking, ReadBooking } from "../src/chain/reindex.js";
import { closeDatabase, fakeChainEvent, openTestDatabase, seedBooking } from "./helpers.js";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

function windowOf(latestLedger: number, oldestLedger: number) {
  return async () => ({ latestLedger, oldestLedger });
}

function pages(eventsByCursor: Record<string, { events: ReturnType<typeof fakeChainEvent>[]; cursor: string }>): FetchEvents {
  return async (cursor) => {
    const key = cursor ?? "";
    return eventsByCursor[key] ?? { events: [], cursor: cursor ?? "done" };
  };
}

test("parseReindexArgs reads the start ledger and flags", () => {
  const parsed = parseReindexArgs(["--start-ledger", "12", "--dry-run", "--resume"]);
  assert.equal(parsed.startLedger, 12);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.resume, true);
});

test("a clean rebuild from an empty processed-events table applies events through processEvent", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    const summary = await runReindex({
      db: result.db,
      startLedger: 10,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      fetchEvents: pages({
        "": { events: [fakeChainEvent({ bookingId, eventType: "locked", ledger: 11 })], cursor: "c1" },
        c1: { events: [], cursor: "c1" },
      }),
      readBooking: async () => undefined,
      getLedgerWindow: windowOf(20, 1),
    });
    assert.equal(summary.applied, 1);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowState, "locked");
    assert.ok(await getProcessedEvent(result.db, bookingId, "locked"));
    assert.equal(await getCursor(result.db), "c1");
    assert.equal(await getReindexProgress(result.db), undefined);
  } finally {
    closeDatabase(result);
  }
});

test("a dry run prints differences and leaves every table byte-for-byte unchanged", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    await setCursor(result.db, "live-cursor");
    const before = result.sqlite.serialize();
    const logs: string[] = [];
    const summary = await runReindex({
      db: result.db,
      startLedger: 10,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      dryRun: true,
      fetchEvents: pages({
        "": { events: [fakeChainEvent({ bookingId, eventType: "locked", ledger: 11 })], cursor: "c1" },
        c1: { events: [], cursor: "c1" },
      }),
      readBooking: async () => undefined,
      getLedgerWindow: windowOf(20, 1),
      log: (message) => logs.push(message),
    });
    assert.equal(summary.applied, 1);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowState, null);
    assert.equal(await getCursor(result.db), "live-cursor");
    assert.deepEqual(result.sqlite.serialize(), before);
    assert.ok(logs.some((message) => message.includes("dry-run")));
  } finally {
    closeDatabase(result);
  }
});

test("a resumed run continues from stored progress after an interruption between pages", async () => {
  const result = openTestDatabase();
  try {
    const firstId = await seedBooking(result);
    const secondId = await seedBooking(result);
    let interrupted = false;
    const fetchEvents: FetchEvents = async (cursor) => {
      if (cursor === undefined) {
        return { events: [fakeChainEvent({ bookingId: firstId, eventType: "locked", ledger: 11 })], cursor: "page-1" };
      }
      if (cursor === "page-1" && !interrupted) {
        interrupted = true;
        throw new Error("interrupted between pages");
      }
      if (cursor === "page-1") {
        return { events: [fakeChainEvent({ bookingId: secondId, eventType: "locked", ledger: 12 })], cursor: "page-2" };
      }
      return { events: [], cursor: "page-2" };
    };

    await assert.rejects(
      () =>
        runReindex({
          db: result.db,
          startLedger: 10,
          contractId: CONTRACT_ID,
          configuredContractId: CONTRACT_ID,
          fetchEvents,
          readBooking: async () => undefined,
          getLedgerWindow: windowOf(20, 1),
        }),
      /interrupted between pages/,
    );
    assert.equal((await getBookingById(result.db, firstId))?.escrowState, "locked");
    assert.equal((await getBookingById(result.db, secondId))?.escrowState, null);
    assert.equal(await getCursor(result.db), undefined);
    const progress = await getReindexProgress(result.db);
    assert.equal(progress?.cursor, "page-1");

    const summary = await runReindex({
      db: result.db,
      startLedger: 10,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      resume: true,
      fetchEvents,
      readBooking: async () => undefined,
      getLedgerWindow: windowOf(20, 1),
    });
    assert.equal((await getBookingById(result.db, secondId))?.escrowState, "locked");
    assert.equal(summary.applied, 1);
    assert.equal(await getCursor(result.db), "page-2");
  } finally {
    closeDatabase(result);
  }
});

test("a stored run is continued only with --resume and for the same contract and start ledger", async () => {
  const result = openTestDatabase();
  try {
    await setReindexProgress(result.db, {
      startLedger: 10,
      phase: "events",
      cursor: "page-1",
      lastBookingId: null,
      contractId: CONTRACT_ID,
      latestLedger: 20,
      oldestLedger: 1,
    });
    const base = {
      db: result.db,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      fetchEvents: (async () => ({ events: [], cursor: "page-1" })) as FetchEvents,
      readBooking: async () => undefined,
      getLedgerWindow: windowOf(20, 1),
    };
    await assert.rejects(() => runReindex({ ...base, startLedger: 10 }), /--resume/);
    await assert.rejects(() => runReindex({ ...base, startLedger: 5, resume: true }), /same --contract-id and --start-ledger/);
    await runReindex({ ...base, startLedger: 10, resume: true });
  } finally {
    closeDatabase(result);
  }
});

test("ledgers older than the retention window fall back to the contract getter snapshot", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    const readBooking: ReadBooking = async (id) => {
      assert.equal(id, bookingId);
      const booking: OnChainBooking = {
        client: "GCLIENT",
        professional: "GPROF",
        token: "CTOKEN",
        amount: "1000000",
        cancelDeadline: 1,
        state: "Released",
      };
      return booking;
    };
    let fetched = false;
    const summary = await runReindex({
      db: result.db,
      startLedger: 5,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      fetchEvents: async () => {
        fetched = true;
        return { events: [], cursor: "after-events" };
      },
      readBooking,
      getLedgerWindow: windowOf(100, 50),
    });
    assert.equal(fetched, true);
    assert.equal(summary.applied, 1);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowState, "released");
  } finally {
    closeDatabase(result);
  }
});

test("a booking the contract has never seen is counted as anomalous", async () => {
  const result = openTestDatabase();
  try {
    await seedBooking(result);
    const summary = await runReindex({
      db: result.db,
      startLedger: 5,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      fetchEvents: async () => ({ events: [], cursor: "done" }),
      readBooking: async () => undefined,
      getLedgerWindow: windowOf(100, 50),
    });
    assert.equal(summary.anomalous, 1);
  } finally {
    closeDatabase(result);
  }
});

test("an unreadable booking makes the summary non-zero without stopping the rest of the run", async () => {
  const result = openTestDatabase();
  try {
    const badId = await seedBooking(result);
    const goodId = await seedBooking(result);
    const summary = await runReindex({
      db: result.db,
      startLedger: 5,
      contractId: CONTRACT_ID,
      configuredContractId: CONTRACT_ID,
      fetchEvents: async () => ({ events: [], cursor: "done" }),
      readBooking: async (id) => {
        if (id === badId) throw new Error("entry archived");
        return {
          client: "GCLIENT",
          professional: "GPROF",
          token: "CTOKEN",
          amount: "1000000",
          cancelDeadline: 1,
          state: "Locked",
        };
      },
      getLedgerWindow: windowOf(100, 50),
    });
    assert.equal(summary.unreadable, 1);
    assert.equal(summary.applied, 1);
    assert.equal((await getBookingById(result.db, goodId))?.escrowState, "locked");
  } finally {
    closeDatabase(result);
  }
});

test("the command refuses a contract id different from the configured one unless overridden", async () => {
  const result = openTestDatabase();
  try {
    await assert.rejects(
      () =>
        runReindex({
          db: result.db,
          startLedger: 1,
          contractId: "COTHER",
          configuredContractId: CONTRACT_ID,
          fetchEvents: async () => ({ events: [], cursor: "done" }),
          readBooking: async () => undefined,
          getLedgerWindow: windowOf(10, 1),
        }),
      /allow-contract-mismatch/,
    );
  } finally {
    closeDatabase(result);
  }
});

test("a start ledger newer than the latest ledger is rejected", async () => {
  const result = openTestDatabase();
  try {
    await assert.rejects(
      () =>
        runReindex({
          db: result.db,
          startLedger: 50,
          contractId: CONTRACT_ID,
          configuredContractId: CONTRACT_ID,
          fetchEvents: async () => ({ events: [], cursor: "done" }),
          readBooking: async () => undefined,
          getLedgerWindow: windowOf(10, 1),
        }),
      /newer than the latest ledger/,
    );
  } finally {
    closeDatabase(result);
  }
});

test("the npm script prints usage when run with no arguments", async () => {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await main([]);
    assert.equal(code, 0);
    assert.match(chunks.join(""), /Usage: npm run reindex/);
    assert.equal(chunks.join(""), REINDEX_USAGE);
  } finally {
    process.stdout.write = original;
  }
});
