/**
 * Issue #261: the booking and discovery queries read through an index, not
 * a full table scan -- proven with `EXPLAIN QUERY PLAN` against a migrated
 * database, on the exact SQL (and bound values) each named function sends.
 * Also checks that every index in `migrations.ts` is declared on its table
 * in `schema.ts` with the same columns and `WHERE`, and that the migration
 * builds the indexes over an existing database that lacks them.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { is } from "drizzle-orm";
import { SQLiteSyncDialect, SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import type BetterSqlite3 from "better-sqlite3";

import {
  countPendingHoldsForWallet,
  getReconcilableBookings,
  insertBookingHoldIfSlotFree,
  listBookingRowsForClient,
  listBookingRowsForProvider,
  listBookingRowsForProviderInRange,
  listPotentialDoubleSales,
} from "../src/db/bookings.js";
import {
  listEarliestFutureSlotsByProvider,
  listFutureSlots,
  listOpenFutureSlots,
  listOpenSlotsInRange,
} from "../src/db/availabilitySlots.js";
import { listApprovedProviderProfilesForDiscover } from "../src/db/providerProfiles.js";
import { listEscrowEventsForParties } from "../src/db/escrowEvents.js";
import { listReviewsForProvider } from "../src/db/reviews.js";
import { listSavedShopsForClient } from "../src/db/savedShops.js";
import { listClientWaitlist, listWaitlistForDate } from "../src/services/waitlist.js";
import { INDEXES, runMigrations } from "../src/db/migrations.js";
import * as schema from "../src/db/schema.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

const NOW = 1_800_000_000;

interface CapturedStatement {
  sql: string;
  params: unknown[];
}

/** Runs `fn` against `sqlite` and returns every statement it executed, with
 * its bound values -- by wrapping `prepare`, which is the only way Drizzle's
 * better-sqlite3 driver talks to the database. */
async function captureStatements(sqlite: BetterSqlite3.Database, fn: () => unknown): Promise<CapturedStatement[]> {
  const captured: CapturedStatement[] = [];
  const original = sqlite.prepare;
  const executing = new Set(["all", "get", "run", "iterate"]);
  const chaining = new Set(["raw", "pluck", "expand", "safeIntegers"]);
  sqlite.prepare = ((source: string) => {
    const statement = original.call(sqlite, source);
    const proxy: unknown = new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown;
        if (typeof value !== "function") return value;
        if (executing.has(property as string)) {
          return (...params: unknown[]) => {
            captured.push({ sql: source, params });
            return (value as (...args: unknown[]) => unknown).apply(target, params);
          };
        }
        if (chaining.has(property as string)) {
          return (...args: unknown[]) => {
            (value as (...args: unknown[]) => unknown).apply(target, args);
            return proxy;
          };
        }
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    });
    return proxy;
  }) as typeof sqlite.prepare;
  try {
    await fn();
  } catch {
    // Only the statement matters here, not its outcome: a write against an
    // empty database may fail its foreign key after the plan is captured.
  } finally {
    sqlite.prepare = original;
  }
  return captured;
}

function explain(sqlite: BetterSqlite3.Database, statement: CapturedStatement): string[] {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...(statement.params as unknown[])) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail);
}

/** A plan line that reads a whole table with no index at all. */
function fullScans(plan: string[]): string[] {
  return plan.filter((line) => /^SCAN /.test(line) && !/ USING (COVERING )?INDEX /.test(line) && line !== "SCAN CONSTANT ROW");
}

interface PlanCase {
  name: string;
  /** Every index that must appear in the plan. */
  indexes: string[];
  run: (db: ReturnType<typeof openTestDatabase>["db"]) => unknown;
}

const CASES: PlanCase[] = [
  {
    name: "insertBookingHoldIfSlotFree",
    indexes: ["idx_bookings_slot_id"],
    run: (db) =>
      insertBookingHoldIfSlotFree(
        db,
        {
          id: "booking",
          providerProfileId: "provider",
          clientWalletAddress: "wallet",
          tokenAddress: "token",
          depositAmount: "1",
          cancelDeadline: NOW,
          slotId: "slot",
          holdExpiresAt: NOW + 600,
          createdAt: NOW,
        },
        NOW,
      ),
  },
  { name: "listBookingRowsForClient", indexes: ["idx_bookings_client_wallet"], run: (db) => listBookingRowsForClient(db, "wallet") },
  { name: "countPendingHoldsForWallet", indexes: ["idx_bookings_client_wallet"], run: (db) => countPendingHoldsForWallet(db, "wallet", NOW) },
  { name: "listBookingRowsForProvider", indexes: ["idx_bookings_provider_state"], run: (db) => listBookingRowsForProvider(db, "provider") },
  {
    name: "listBookingRowsForProviderInRange",
    indexes: ["idx_bookings_provider_state"],
    run: (db) => listBookingRowsForProviderInRange(db, "provider", NOW, NOW + 86_400),
  },
  { name: "getReconcilableBookings", indexes: ["idx_bookings_open_escrow"], run: (db) => getReconcilableBookings(db) },
  {
    name: "listPotentialDoubleSales",
    indexes: ["idx_bookings_open_escrow", "idx_bookings_slot_id"],
    run: (db) => listPotentialDoubleSales(db, NOW),
  },
  {
    name: "listFutureSlots",
    // The shop's own calendar: its partial unique index is the narrowest.
    indexes: ["availability_slots_own_start"],
    run: (db) => listFutureSlots(db, "provider", { now: NOW, withinSeconds: 30 * 86_400 }),
  },
  {
    name: "listOpenFutureSlots",
    indexes: ["idx_availability_slots_provider_start", "idx_bookings_slot_id"],
    run: (db) => listOpenFutureSlots(db, "provider", { now: NOW }),
  },
  {
    name: "listEarliestFutureSlotsByProvider",
    indexes: ["idx_availability_slots_provider_start", "idx_bookings_slot_id"],
    run: (db) => listEarliestFutureSlotsByProvider(db, ["provider-a", "provider-b"], { now: NOW, limit: 3 }),
  },
  {
    name: "listOpenSlotsInRange",
    indexes: ["idx_availability_slots_provider_start", "idx_bookings_slot_id"],
    run: (db) => listOpenSlotsInRange(db, "provider", NOW, NOW + 86_400, NOW),
  },
  {
    name: "listApprovedProviderProfilesForDiscover (by category)",
    indexes: ["idx_provider_profiles_discoverable"],
    run: (db) => listApprovedProviderProfilesForDiscover(db, { categoryId: "category" }),
  },
  {
    name: "listApprovedProviderProfilesForDiscover (all)",
    indexes: ["idx_provider_profiles_discoverable"],
    run: (db) => listApprovedProviderProfilesForDiscover(db, {}),
  },
  {
    name: "listEscrowEventsForParties",
    indexes: ["idx_escrow_events_booking_wallet"],
    run: (db) => listEscrowEventsForParties(db, "wallet", ["booking-a", "booking-b"]),
  },
  {
    name: "listReviewsForProvider",
    indexes: ["idx_bookings_provider_state", "sqlite_autoindex_reviews_2"],
    run: (db) => listReviewsForProvider(db, "provider"),
  },
  {
    name: "listSavedShopsForClient",
    indexes: ["sqlite_autoindex_saved_shops_2"],
    run: (db) => listSavedShopsForClient(db, "wallet"),
  },
  {
    name: "listWaitlistForDate",
    indexes: ["idx_waitlist_entries_provider_date"],
    run: (db) => listWaitlistForDate(db, "provider", "2027-01-01"),
  },
  { name: "listClientWaitlist", indexes: ["idx_waitlist_entries_client"], run: (db) => listClientWaitlist(db, "wallet") },
];

for (const planCase of CASES) {
  test(`${planCase.name} reads through ${planCase.indexes.join(" and ")}, never a full table scan`, async () => {
    const result = openTestDatabase();
    try {
      const statements = await captureStatements(result.sqlite, () => planCase.run(result.db));
      assert.ok(statements.length > 0, "the function sent no statement");
      const plan = statements.flatMap((statement) => explain(result.sqlite, statement));
      for (const index of planCase.indexes) {
        assert.ok(
          plan.some((line) => line.includes(`USING INDEX ${index}`) || line.includes(`USING COVERING INDEX ${index}`)),
          `expected ${index} in the plan:\n${plan.join("\n")}`,
        );
      }
      assert.deepEqual(fullScans(plan), [], `full table scan in the plan:\n${plan.join("\n")}`);
    } finally {
      closeDatabase(result);
    }
  });
}

test("challenge rows can be swept by expiry through their own index", () => {
  const result = openTestDatabase();
  try {
    for (const [table, index] of [
      ["used_challenge_nonces", "idx_used_challenge_nonces_expires_at"],
      ["webauthn_challenges", "idx_webauthn_challenges_expires_at"],
    ] as const) {
      const plan = explain(result.sqlite, { sql: `SELECT 1 FROM ${table} WHERE expires_at <= ?`, params: [NOW] });
      assert.ok(plan.some((line) => line.includes(index)), plan.join("\n"));
    }
  } finally {
    closeDatabase(result);
  }
});

interface MigratedIndex {
  name: string;
  table: string;
  columns: string[];
  where: string | null;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").replace(/"/g, "").trim().toLowerCase();
}

function migratedIndexes(sqlite: BetterSqlite3.Database): MigratedIndex[] {
  const rows = sqlite
    .prepare(`SELECT name, tbl_name AS "table", sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name`)
    .all() as Array<{ name: string; table: string; sql: string }>;
  return rows.map((row) => {
    const columns = (
      sqlite.prepare(`PRAGMA index_xinfo(${row.name})`).all() as Array<{ name: string | null; desc: number; key: number }>
    )
      .filter((column) => column.key === 1)
      .map((column) => `${column.name}${column.desc ? " desc" : ""}`);
    const whereAt = row.sql.search(/\sWHERE\s/i);
    return {
      name: row.name,
      table: row.table,
      columns,
      where: whereAt === -1 ? null : normalise(row.sql.slice(whereAt).replace(/^\s*WHERE\s+/i, "")),
    };
  });
}

function declaredIndexes(): MigratedIndex[] {
  const dialect = new SQLiteSyncDialect();
  const declared: MigratedIndex[] = [];
  for (const table of Object.values(schema)) {
    if (!is(table, SQLiteTable)) continue;
    const config = getTableConfig(table);
    for (const index of config.indexes) {
      declared.push({
        name: index.config.name,
        table: config.name,
        columns: index.config.columns.map((column) =>
          "name" in column && typeof column.name === "string" ? column.name : normalise(dialect.sqlToQuery(column as never).sql),
        ),
        where: index.config.where ? normalise(dialect.sqlToQuery(index.config.where).sql) : null,
      });
    }
  }
  return declared.sort((a, b) => a.name.localeCompare(b.name));
}

test("every migrated index is declared in schema.ts with the same table, columns and WHERE", () => {
  const result = openTestDatabase();
  try {
    assert.deepEqual(migratedIndexes(result.sqlite), declaredIndexes());
    assert.deepEqual(
      migratedIndexes(result.sqlite).map((index) => index.name),
      INDEXES.map((index) => index.name).sort(),
    );
  } finally {
    closeDatabase(result);
  }
});

test("the migration builds missing indexes over existing rows, and is a no-op once they exist", () => {
  const result = openTestDatabase();
  try {
    const { sqlite } = result;
    sqlite.exec(`INSERT INTO categories (id, name, slug) VALUES ('c', 'C', 'c')`);
    sqlite.exec(`INSERT INTO provider_profiles (id, wallet_address, category_id, session_format, session_length_minutes,
      price_amount, deposit_rate_bps, cancellation_window_hours, is_approved, created_at)
      VALUES ('p', 'GP', 'c', 'online', 60, '100', 2000, 24, 1, 0)`);
    const insert = sqlite.prepare(`INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address,
      deposit_amount, cancel_deadline, escrow_contract_id, escrow_state, created_at) VALUES (?, 'p', ?, 't', '1', 0, ?, ?, 0)`);
    for (let i = 0; i < 500; i += 1) {
      // Many duplicate wallets and contract ids -- none of the indexes is
      // unique, so an existing database's data can never fail the build.
      insert.run(`b${i}`, `wallet-${i % 7}`, i % 3 === 0 ? null : `contract-${i % 11}`, i % 2 === 0 ? null : "released");
    }
    for (const index of INDEXES) sqlite.exec(`DROP INDEX ${index.name}`);

    runMigrations(sqlite);
    assert.deepEqual(migratedIndexes(sqlite).map((index) => index.name), INDEXES.map((index) => index.name).sort());
    const open = sqlite.prepare(`SELECT COUNT(*) AS n FROM bookings INDEXED BY idx_bookings_open_escrow
      WHERE escrow_contract_id IS NOT NULL AND (escrow_state IS NULL OR escrow_state NOT IN ('released', 'refunded'))`).get() as { n: number };
    const expected = sqlite.prepare(`SELECT COUNT(*) AS n FROM bookings NOT INDEXED
      WHERE escrow_contract_id IS NOT NULL AND (escrow_state IS NULL OR escrow_state NOT IN ('released', 'refunded'))`).get() as { n: number };
    assert.equal(open.n, expected.n);

    const changesBefore = sqlite.prepare(`SELECT total_changes() AS n`).get() as { n: number };
    runMigrations(sqlite);
    const changesAfter = sqlite.prepare(`SELECT total_changes() AS n`).get() as { n: number };
    assert.equal(changesAfter.n, changesBefore.n);
  } finally {
    closeDatabase(result);
  }
});
