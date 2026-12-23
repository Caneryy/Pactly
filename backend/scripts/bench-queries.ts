/**
 * Issue #261: times the booking and discovery queries on a seeded database
 * at a realistic size, first without the secondary indexes in
 * `src/db/migrations.ts`'s `INDEXES` that issue added, then
 * after the migration builds them -- and times the build itself, which a
 * live database's other writers wait on, against the 5-second busy timeout.
 * Also times the hold insert, the one hot write path the new indexes add
 * cost to.
 *
 *   npm run -w backend bench:queries
 *   BENCH_SCALE=0.2 npm run -w backend bench:queries   # smaller, quicker
 *
 * Works on a throwaway file under the OS temp directory; never touches the
 * configured database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { openDatabase, closeDatabase, type Db } from "../src/db/client.js";
import { INDEXES, runMigrations } from "../src/db/migrations.js";
import {
  countPendingHoldsForWallet,
  getReconcilableBookings,
  insertBookingHoldIfSlotFree,
  listBookingRowsForClient,
  listBookingRowsForProvider,
  listPotentialDoubleSales,
} from "../src/db/bookings.js";
import { listEarliestFutureSlotsByProvider, listOpenFutureSlots, listOpenSlotsInRange } from "../src/db/availabilitySlots.js";
import { listApprovedProviderProfilesForDiscover } from "../src/db/providerProfiles.js";
import { listEscrowEventsForParties } from "../src/db/escrowEvents.js";
import { listReviewsForProvider } from "../src/db/reviews.js";

/** The two indexes `migrations.ts` already created before issue #261 stay
 * in place for "before", so it measures that issue's change and nothing
 * else. */
const PRE_EXISTING = new Set(["idx_bookings_slot_id", "idx_admin_decision_audit_decided_at"]);
const NEW_INDEXES = INDEXES.filter((index) => !PRE_EXISTING.has(index.name));

const SCALE = Number(process.env.BENCH_SCALE ?? "1");
const PROVIDERS = Math.round(400 * SCALE);
const SLOTS_PER_PROVIDER = 500;
const CLIENTS = Math.round(10_000 * SCALE);
const BOOKINGS = Math.round(150_000 * SCALE);
const CATEGORIES = 8;
const NOW = 1_800_000_000;
const DAY = 86_400;

/** Deterministic, so two runs seed the same data. */
let seed = 261;
function random(): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
}
function pick(n: number): number {
  return Math.floor(random() * n);
}

function seedDatabase(sqlite: ReturnType<typeof openDatabase>["sqlite"]): Record<string, number> {
  sqlite.pragma("synchronous = OFF");
  sqlite.transaction(() => {
    const category = sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, ?, ?)`);
    for (let c = 0; c < CATEGORIES; c += 1) category.run(`cat-${c}`, `Category ${c}`, `category-${c}`);

    const provider = sqlite.prepare(`INSERT INTO provider_profiles (id, wallet_address, category_id, display_name,
      session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours,
      is_approved, suspended_at, created_at) VALUES (?, ?, ?, ?, 'online', 60, '1000000', 2000, 24, ?, ?, 0)`);
    const slot = sqlite.prepare(`INSERT INTO availability_slots (id, provider_profile_id, starts_at, withdrawn_at, created_at)
      VALUES (?, ?, ?, ?, 0)`);
    for (let p = 0; p < PROVIDERS; p += 1) {
      provider.run(`prov-${p}`, `GPROV${p}`, `cat-${p % CATEGORIES}`, `Shop ${p}`, p % 10 === 0 ? 0 : 1, p % 50 === 0 ? NOW : null);
      // Half the slots in the past, half ahead -- one an hour, spread over days.
      for (let s = 0; s < SLOTS_PER_PROVIDER; s += 1) {
        const startsAt = NOW + (s - SLOTS_PER_PROVIDER / 2) * 3 * 3600;
        slot.run(`slot-${p}-${s}`, `prov-${p}`, startsAt, s % 40 === 0 ? NOW - DAY : null);
      }
    }

    const booking = sqlite.prepare(`INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address,
      deposit_amount, cancel_deadline, escrow_state, escrow_contract_id, slot_id, hold_expires_at, created_at)
      VALUES (?, ?, ?, 'USDC', '200000', 0, ?, ?, ?, ?, 0)`);
    const event = sqlite.prepare(`INSERT INTO escrow_events (id, booking_id, wallet_address, type, created_at) VALUES (?, ?, ?, ?, ?)`);
    const review = sqlite.prepare(`INSERT INTO reviews (id, booking_id, client_wallet_address, rating, created_at) VALUES (?, ?, ?, 5, ?)`);
    for (let b = 0; b < BOOKINGS; b += 1) {
      const p = pick(PROVIDERS);
      const wallet = `GCLIENT${pick(CLIENTS)}`;
      // Most bookings ever made are finished: ~75% terminal, ~8% open
      // escrows, the rest unlocked holds (almost all long expired).
      const roll = random();
      const state = roll < 0.6 ? "released" : roll < 0.75 ? "refunded" : roll < 0.83 ? "locked" : null;
      const contract = state !== null || roll > 0.97 ? `CCONTRACT${b}` : null;
      const holdExpiresAt = state === null ? (roll > 0.99 ? NOW + 600 : NOW - pick(365) * DAY) : NOW - DAY;
      const id = `book-${b}`;
      booking.run(id, `prov-${p}`, wallet, state, contract, `slot-${p}-${pick(SLOTS_PER_PROVIDER)}`, holdExpiresAt);
      if (state !== null) {
        event.run(`ev-${b}-c`, id, wallet, "lock", b);
        event.run(`ev-${b}-p`, id, `GPROV${p}`, "lock", b);
      }
      if (state === "released" && b % 4 === 0) review.run(`rev-${b}`, id, wallet, b);
    }
    const waitlist = sqlite.prepare(`INSERT OR IGNORE INTO waitlist_entries (id, provider_profile_id, client_wallet_address, date, created_at)
      VALUES (?, ?, ?, ?, 0)`);
    for (let w = 0; w < BOOKINGS / 10; w += 1) {
      waitlist.run(`wait-${w}`, `prov-${pick(PROVIDERS)}`, `GCLIENT${pick(CLIENTS)}`, `2027-01-${String(1 + pick(28)).padStart(2, "0")}`);
    }
  })();
  sqlite.pragma("synchronous = FULL");
  const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return Object.fromEntries(
    ["provider_profiles", "availability_slots", "bookings", "escrow_events", "reviews", "waitlist_entries"].map((t) => [t, count(t)]),
  );
}

type Query = [name: string, run: (db: Db, i: number) => unknown];

const QUERIES: Query[] = [
  ["listBookingRowsForClient", (db, i) => listBookingRowsForClient(db, `GCLIENT${i % CLIENTS}`)],
  ["countPendingHoldsForWallet", (db, i) => countPendingHoldsForWallet(db, `GCLIENT${i % CLIENTS}`, NOW)],
  ["listBookingRowsForProvider", (db, i) => listBookingRowsForProvider(db, `prov-${i % PROVIDERS}`)],
  ["getReconcilableBookings", (db) => getReconcilableBookings(db)],
  ["listPotentialDoubleSales", (db) => listPotentialDoubleSales(db, NOW)],
  ["listOpenFutureSlots", (db, i) => listOpenFutureSlots(db, `prov-${i % PROVIDERS}`, { now: NOW, withinSeconds: 30 * DAY })],
  [
    "listEarliestFutureSlotsByProvider (24 cards)",
    (db, i) => listEarliestFutureSlotsByProvider(db, Array.from({ length: 24 }, (_, k) => `prov-${(i + k) % PROVIDERS}`), { now: NOW, limit: 3 }),
  ],
  ["listOpenSlotsInRange", (db, i) => listOpenSlotsInRange(db, `prov-${i % PROVIDERS}`, NOW, NOW + DAY, NOW)],
  ["listApprovedProviderProfilesForDiscover", (db, i) => listApprovedProviderProfilesForDiscover(db, { categoryId: `cat-${i % CATEGORIES}` })],
  ["listEscrowEventsForParties (20 bookings)", (db, i) => listEscrowEventsForParties(db, `GCLIENT${i % CLIENTS}`, Array.from({ length: 20 }, (_, k) => `book-${(i * 20 + k) % BOOKINGS}`))],
  ["listReviewsForProvider", (db, i) => listReviewsForProvider(db, `prov-${i % PROVIDERS}`)],
];

async function median(run: (i: number) => unknown, iterations: number): Promise<number> {
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const started = performance.now();
    await run(i);
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

async function timeQueries(db: Db): Promise<Map<string, number>> {
  const timings = new Map<string, number>();
  for (const [name, run] of QUERIES) {
    await run(db, 0); // warm the page cache and statement
    timings.set(name, await median((i) => run(db, i + 1), 25));
  }
  return timings;
}

/** 500 holds on free future slots, inside a transaction that is rolled
 * back so both phases write against identical data. Per-hold median. */
async function timeHolds(opened: ReturnType<typeof openDatabase>): Promise<number> {
  opened.sqlite.exec("BEGIN");
  try {
    return await median(
      (i) =>
        insertBookingHoldIfSlotFree(
          opened.db,
          {
            id: `bench-hold-${i}`,
            providerProfileId: `prov-${i % PROVIDERS}`,
            clientWalletAddress: `GCLIENT${i % CLIENTS}`,
            tokenAddress: "USDC",
            depositAmount: "200000",
            cancelDeadline: NOW,
            slotId: `slot-${i % PROVIDERS}-${SLOTS_PER_PROVIDER - 1 - Math.floor(i / PROVIDERS)}`,
            holdExpiresAt: NOW + 600,
            createdAt: NOW,
          },
          NOW,
        ),
      500,
    );
  } finally {
    opened.sqlite.exec("ROLLBACK");
  }
}

const directory = mkdtempSync(join(tmpdir(), "pactly-bench-"));
const opened = openDatabase(join(directory, "bench.sqlite"));
try {
  for (const index of NEW_INDEXES) opened.sqlite.exec(`DROP INDEX IF EXISTS ${index.name}`);
  const seedStarted = performance.now();
  const counts = seedDatabase(opened.sqlite);
  console.log(`Seeded in ${((performance.now() - seedStarted) / 1000).toFixed(1)} s:`);
  for (const [table, n] of Object.entries(counts)) console.log(`  ${table.padEnd(20)} ${n.toLocaleString("en-US")}`);

  const before = await timeQueries(opened.db);
  const holdBefore = await timeHolds(opened);

  const buildStarted = performance.now();
  runMigrations(opened.sqlite);
  const buildMs = performance.now() - buildStarted;
  const after = await timeQueries(opened.db);
  const holdAfter = await timeHolds(opened);

  const width = Math.max(...QUERIES.map(([name]) => name.length));
  console.log(`\nMedian of 25 runs, ms`);
  console.log(`${"query".padEnd(width)}  ${"before".padStart(9)}  ${"after".padStart(9)}  ${"speed-up".padStart(9)}`);
  for (const [name] of QUERIES) {
    const b = before.get(name) ?? 0;
    const a = after.get(name) ?? 0;
    console.log(`${name.padEnd(width)}  ${b.toFixed(3).padStart(9)}  ${a.toFixed(3).padStart(9)}  ${`${(b / a).toFixed(0)}x`.padStart(9)}`);
  }
  console.log(`\nHold insert (insertBookingHoldIfSlotFree), median of 500, ms: before ${holdBefore.toFixed(3)}, after ${holdAfter.toFixed(3)}`);
  console.log(`Index build over the seeded database (one IMMEDIATE transaction): ${buildMs.toFixed(0)} ms (busy timeout 5000 ms)`);
} finally {
  closeDatabase(opened);
  rmSync(directory, { recursive: true, force: true });
}
