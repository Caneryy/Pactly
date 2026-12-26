/**
 * Small db-layer tests: bookings, the event worker's cursor, and the
 * processed-events dedupe ledger, each against a real temporary SQLite
 * database. Includes the I/O matrix's amount round-trip row: an `i128`
 * amount at the top of the range stored and read back as the identical
 * string, with no precision lost.
 */
import "./testConfigEnv.js";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { is } from "drizzle-orm";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";

import { getBookingById, updateBalanceState, updateEscrowContractId, updateEscrowState } from "../src/db/bookings.js";
import { getProviderProfileById, updateProviderProfileRules } from "../src/db/providerProfiles.js";
import { getAnchorJwt, upsertAnchorJwt } from "../src/db/anchorJwts.js";
import { redeemChallengeNonceIfUnused } from "../src/db/challengeNonces.js";
import { getCursor, setCursor } from "../src/db/cursor.js";
import { getProcessedEvent, insertProcessedEventIfNew } from "../src/db/processedEvents.js";
import * as schema from "../src/db/schema.js";
import { providerApplications, reviews } from "../src/db/schema.js";
import {
  runMigrations,
  getVersion,
  LATEST,
  NewerDatabaseError,
  runMigration,
  hasColumn,
  type Migration,
} from "../src/db/migrations.js";
import { processEvent } from "../src/chain/event-worker.js";
import { openDatabase } from "../src/db/client.js";
import {
  acquireServerLock,
  backupDatabase,
  checkFileIntegrity,
  DatabaseInUseError,
  IntegrityCheckError,
  listBackups,
  NewerSchemaError,
  restoreDatabase,
  writeRotatingBackup,
} from "../src/db/maintenance.js";
import { startRunner } from "../src/runner.js";
import { closeDatabase, fakeChainEvent, openTestDatabase, randomBookingId, seedBooking, seedCategory } from "./helpers.js";

/** 2^127 - 1: the top of the signed i128 range the contract's deposit
 * amount type can hold (AD-7 -- stored and carried as a string, never a
 * float, never a SQLite INTEGER, which cannot hold this without loss). */
const I128_MAX = "170141183460469231731687303715884105727";

test("an i128-max deposit amount is stored and read back as the identical string", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result, { depositAmount: I128_MAX });
    const booking = await getBookingById(result.db, bookingId);
    assert.equal(booking?.depositAmount, I128_MAX);
    assert.equal(typeof booking?.depositAmount, "string");
  } finally {
    closeDatabase(result);
  }
});

test("updateEscrowState touches only escrow_state, never balance_state", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result, { balanceState: "paid_platform" });
    await updateEscrowState(result.db, bookingId, "locked");
    const booking = await getBookingById(result.db, bookingId);
    assert.equal(booking?.escrowState, "locked");
    assert.equal(booking?.balanceState, "paid_platform");
  } finally {
    closeDatabase(result);
  }
});

test("updateBalanceState touches only balance_state, never escrow_state", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    // Route escrow_state through the real single writer (the event worker)
    // rather than calling updateEscrowState directly as a stand-in for it:
    // only chain/event-worker.ts may write escrow_state (AD-1/AD-3), and a
    // test helper that writes it directly is exactly the "test helper that
    // pretends to be [the event worker]" case the spec's Never list rules
    // out. `updateEscrowState touches only escrow_state...` above is the
    // one legitimate exception -- it is db/bookings.ts's own unit test.
    await processEvent(result.db, fakeChainEvent({ bookingId, eventType: "released" }));
    await updateBalanceState(result.db, bookingId, "paid_cash");
    const booking = await getBookingById(result.db, bookingId);
    assert.equal(booking?.balanceState, "paid_cash");
    assert.equal(booking?.escrowState, "released");
  } finally {
    closeDatabase(result);
  }
});

test("updateEscrowState throws for an unknown booking id instead of silently writing nothing", async () => {
  const result = openTestDatabase();
  try {
    await assert.rejects(() => updateEscrowState(result.db, randomBookingId(), "locked"), TypeError);
  } finally {
    closeDatabase(result);
  }
});

test("updateBalanceState throws for an unknown booking id instead of silently writing nothing", async () => {
  const result = openTestDatabase();
  try {
    await assert.rejects(() => updateBalanceState(result.db, randomBookingId(), "paid_cash"), TypeError);
  } finally {
    closeDatabase(result);
  }
});

test("getCursor is undefined before the worker has ever run", async () => {
  const result = openTestDatabase();
  try {
    assert.equal(await getCursor(result.db), undefined);
  } finally {
    closeDatabase(result);
  }
});

test("setCursor persists and can be updated in place (restart resumes from the latest value)", async () => {
  const result = openTestDatabase();
  try {
    await setCursor(result.db, "cursor-1");
    assert.equal(await getCursor(result.db), "cursor-1");
    await setCursor(result.db, "cursor-2");
    assert.equal(await getCursor(result.db), "cursor-2");
  } finally {
    closeDatabase(result);
  }
});

test("getAnchorJwt is undefined for a wallet with no cached anchor JWT", async () => {
  const result = openTestDatabase();
  try {
    assert.equal(await getAnchorJwt(result.db, "GNOCACHE"), undefined);
  } finally {
    closeDatabase(result);
  }
});

test("upsertAnchorJwt writes a wallet's anchor JWT and getAnchorJwt reads it back", async () => {
  const result = openTestDatabase();
  try {
    await upsertAnchorJwt(result.db, { walletAddress: "GWALLET1", jwt: "jwt-1", expiresAt: 1_000 });
    const row = await getAnchorJwt(result.db, "GWALLET1");
    assert.equal(row?.jwt, "jwt-1");
    assert.equal(row?.expiresAt, 1_000);
  } finally {
    closeDatabase(result);
  }
});

test("upsertAnchorJwt replaces a wallet's cached anchor JWT in place (never a second row)", async () => {
  const result = openTestDatabase();
  try {
    await upsertAnchorJwt(result.db, { walletAddress: "GWALLET1", jwt: "jwt-1", expiresAt: 1_000 });
    await upsertAnchorJwt(result.db, { walletAddress: "GWALLET1", jwt: "jwt-2", expiresAt: 2_000 });
    const row = await getAnchorJwt(result.db, "GWALLET1");
    assert.equal(row?.jwt, "jwt-2");
    assert.equal(row?.expiresAt, 2_000);
  } finally {
    closeDatabase(result);
  }
});

test("redeemChallengeNonceIfUnused returns true for a fresh nonce and false for a replay of the same one", async () => {
  const result = openTestDatabase();
  try {
    const first = await redeemChallengeNonceIfUnused(result.db, "nonce-1", Date.now() + 1_000);
    assert.equal(first, true);
    const replay = await redeemChallengeNonceIfUnused(result.db, "nonce-1", Date.now() + 1_000);
    assert.equal(replay, false);
  } finally {
    closeDatabase(result);
  }
});

test("redeemChallengeNonceIfUnused treats different nonces independently", async () => {
  const result = openTestDatabase();
  try {
    assert.equal(await redeemChallengeNonceIfUnused(result.db, "nonce-a", Date.now() + 1_000), true);
    assert.equal(await redeemChallengeNonceIfUnused(result.db, "nonce-b", Date.now() + 1_000), true);
  } finally {
    closeDatabase(result);
  }
});

test("insertProcessedEventIfNew returns true for a fresh (booking_id, event_type) and false for a replay", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    const event = {
      bookingId,
      eventType: "locked",
      amount: "1000000",
      ledger: 1,
      eventId: "evt-1",
      isAnomaly: false,
      processedAt: Date.now(),
    };
    assert.equal(await insertProcessedEventIfNew(result.db, event), true);
    assert.equal(await insertProcessedEventIfNew(result.db, { ...event, eventId: "evt-2" }), false);

    const row = await getProcessedEvent(result.db, bookingId, "locked");
    assert.equal(row?.eventId, "evt-1");
  } finally {
    closeDatabase(result);
  }
});

test("runMigrations adds escrow_contract_id to a bookings table created before Story 2.6 (ALTER, not a no-op CREATE)", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // The pre-2.6 DDL: no escrow_contract_id column. `CREATE TABLE IF NOT
    // EXISTS` in migrations.ts is a silent no-op against a table that
    // already exists this way, so only a real ALTER TABLE (guarded by
    // PRAGMA table_info) can bring it up to date.
    sqlite.exec(`CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_category_id TEXT
    )`);
    sqlite.exec(`CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL UNIQUE, category_id TEXT NOT NULL REFERENCES categories(id),
      bio TEXT NOT NULL DEFAULT '', languages TEXT NOT NULL DEFAULT '[]', session_format TEXT NOT NULL,
      session_length_minutes INTEGER NOT NULL, price_amount TEXT NOT NULL, deposit_rate_bps INTEGER NOT NULL,
      cancellation_window_hours INTEGER NOT NULL, is_approved INTEGER NOT NULL DEFAULT 0,
      verified_session_count INTEGER NOT NULL DEFAULT 0, provider_cancellation_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', created_at INTEGER NOT NULL
    )`);

    const categoryId = randomUUID();
    sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, 'Consulting', ?)`).run(categoryId, `consulting-${categoryId}`);
    const providerProfileId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO provider_profiles
          (id, wallet_address, category_id, session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours, created_at)
         VALUES (?, ?, ?, 'video', 50, '10000000', 2000, 24, ?)`,
      )
      .run(providerProfileId, `GPROVIDER${providerProfileId.replace(/-/g, "").toUpperCase()}`, categoryId, Date.now());
    const bookingId = randomBookingId();
    sqlite
      .prepare(
        `INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address, deposit_amount, cancel_deadline, created_at)
         VALUES (?, ?, 'GCLIENTPRE26', 'CTOKENPRE26', '1000000', ?, ?)`,
      )
      .run(bookingId, providerProfileId, Math.floor(Date.now() / 1000) + 3600, Date.now());

    // The migration under test: must add the missing column in place,
    // without touching the row already there.
    runMigrations(sqlite);

    const db = drizzle(sqlite, { schema });
    const contractId = "CFAKECONTRACTIDFORMIGRATIONTEST00000000000000000000000";
    await updateEscrowContractId(db, bookingId, contractId);
    const booking = await getBookingById(db, bookingId);
    assert.equal(booking?.escrowContractId, contractId);
    assert.equal(booking?.clientWalletAddress, "GCLIENTPRE26", "the pre-existing row must survive the migration");
  } finally {
    sqlite.close();
  }
});

test("runMigrations adds display_name/title/location to a provider_profiles table created before Story 3.1 (ALTER, not a no-op CREATE)", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // The pre-3.1 DDL: no display_name/title/location columns.
    sqlite.exec(`CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_category_id TEXT
    )`);
    sqlite.exec(`CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL UNIQUE, category_id TEXT NOT NULL REFERENCES categories(id),
      bio TEXT NOT NULL DEFAULT '', languages TEXT NOT NULL DEFAULT '[]', session_format TEXT NOT NULL,
      session_length_minutes INTEGER NOT NULL, price_amount TEXT NOT NULL, deposit_rate_bps INTEGER NOT NULL,
      cancellation_window_hours INTEGER NOT NULL, is_approved INTEGER NOT NULL DEFAULT 0,
      verified_session_count INTEGER NOT NULL DEFAULT 0, provider_cancellation_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', created_at INTEGER NOT NULL
    )`);

    const categoryId = randomUUID();
    sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, 'Consulting', ?)`).run(categoryId, `consulting-${categoryId}`);
    const providerProfileId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO provider_profiles
          (id, wallet_address, category_id, session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours, created_at)
         VALUES (?, ?, ?, 'video', 50, '10000000', 2000, 24, ?)`,
      )
      .run(providerProfileId, `GPROVIDERPRE31${providerProfileId.replace(/-/g, "").toUpperCase()}`, categoryId, Date.now());

    // The migration under test: must add the three missing columns in
    // place, without touching the row already there.
    runMigrations(sqlite);

    const db = drizzle(sqlite, { schema });
    const profile = await getProviderProfileById(db, providerProfileId);
    assert.equal(profile?.displayName, "", "a pre-existing row gets the column's default, not an error");
    assert.equal(profile?.title, "");
    assert.equal(profile?.location, "");
    assert.equal(profile?.sessionFormat, "video", "the pre-existing row must survive the migration");

    await updateProviderProfileRules(db, providerProfileId, {
      priceAmount: "20000000",
      depositRateBps: 3000,
      cancellationWindowHours: 48,
      bufferMinutes: 0,
    });
    const updated = await getProviderProfileById(db, providerProfileId);
    assert.equal(updated?.priceAmount, "20000000");
  } finally {
    sqlite.close();
  }
});

test("runMigrations creates availability_slots for a database created before Story 3.1", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // No availability_slots table at all -- simulates a database from
    // before this story existed.
    sqlite.exec(`CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_category_id TEXT
    )`);
    runMigrations(sqlite);
    const columns = sqlite.prepare(`PRAGMA table_info(availability_slots)`).all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "starts_at"));
  } finally {
    sqlite.close();
  }
});

test("runMigrations adds slot_id/hold_expires_at/escrow_deploy_xdr to a bookings table created before Story 3.4 (ALTER, not a no-op CREATE)", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // The pre-3.4 DDL: no slot_id/hold_expires_at/escrow_deploy_xdr columns
    // (Story 2.6's own shape, escrow_contract_id included).
    sqlite.exec(`CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_category_id TEXT
    )`);
    sqlite.exec(`CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL UNIQUE, category_id TEXT NOT NULL REFERENCES categories(id),
      display_name TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '', languages TEXT NOT NULL DEFAULT '[]', session_format TEXT NOT NULL,
      session_length_minutes INTEGER NOT NULL, price_amount TEXT NOT NULL, deposit_rate_bps INTEGER NOT NULL,
      cancellation_window_hours INTEGER NOT NULL, is_approved INTEGER NOT NULL DEFAULT 0,
      verified_session_count INTEGER NOT NULL DEFAULT 0, provider_cancellation_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', escrow_contract_id TEXT, created_at INTEGER NOT NULL
    )`);

    const categoryId = randomUUID();
    sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, 'Consulting', ?)`).run(categoryId, `consulting-${categoryId}`);
    const providerProfileId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO provider_profiles
          (id, wallet_address, category_id, session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours, created_at)
         VALUES (?, ?, ?, 'video', 50, '10000000', 2000, 24, ?)`,
      )
      .run(providerProfileId, `GPROVIDERPRE34${providerProfileId.replace(/-/g, "").toUpperCase()}`, categoryId, Date.now());
    const bookingId = randomBookingId();
    sqlite
      .prepare(
        `INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address, deposit_amount, cancel_deadline, created_at)
         VALUES (?, ?, 'GCLIENTPRE34', 'CTOKENPRE34', '1000000', ?, ?)`,
      )
      .run(bookingId, providerProfileId, Math.floor(Date.now() / 1000) + 3600, Date.now());

    // The migration under test: must add the three missing columns in
    // place, without touching the row already there.
    runMigrations(sqlite);

    const columns = sqlite.prepare(`PRAGMA table_info(bookings)`).all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "slot_id"));
    assert.ok(columns.some((column) => column.name === "hold_expires_at"));
    assert.ok(columns.some((column) => column.name === "escrow_deploy_xdr"));

    const db = drizzle(sqlite, { schema });
    const booking = await getBookingById(db, bookingId);
    assert.equal(booking?.slotId, null);
    assert.equal(booking?.holdExpiresAt, null);
    assert.equal(booking?.escrowDeployXdr, null);
    assert.equal(booking?.clientWalletAddress, "GCLIENTPRE34", "the pre-existing row must survive the migration");
  } finally {
    sqlite.close();
  }
});

test("runMigrations adds Story 3.6's five action tx-hash columns to a bookings table created before it, and creates escrow_dispute_openings (ALTER, not a no-op CREATE)", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // The pre-3.6 DDL: Story 3.4's own shape (escrow_deploy_xdr and
    // friends), but none of Story 3.6's five action tx-hash columns.
    sqlite.exec(`CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_category_id TEXT
    )`);
    sqlite.exec(`CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL UNIQUE, category_id TEXT NOT NULL REFERENCES categories(id),
      display_name TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '', languages TEXT NOT NULL DEFAULT '[]', session_format TEXT NOT NULL,
      session_length_minutes INTEGER NOT NULL, price_amount TEXT NOT NULL, deposit_rate_bps INTEGER NOT NULL,
      cancellation_window_hours INTEGER NOT NULL, is_approved INTEGER NOT NULL DEFAULT 0,
      verified_session_count INTEGER NOT NULL DEFAULT 0, provider_cancellation_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE availability_slots (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      starts_at INTEGER NOT NULL, withdrawn_at INTEGER, created_at INTEGER NOT NULL,
      UNIQUE (provider_profile_id, starts_at)
    )`);
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', escrow_contract_id TEXT, slot_id TEXT REFERENCES availability_slots(id),
      hold_expires_at INTEGER, escrow_deploy_xdr TEXT, escrow_deploy_tx_hash TEXT, escrow_fund_tx_hash TEXT,
      deploy_submitted_at INTEGER, created_at INTEGER NOT NULL
    )`);

    const categoryId = randomUUID();
    sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, 'Consulting', ?)`).run(categoryId, `consulting-${categoryId}`);
    const providerProfileId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO provider_profiles
          (id, wallet_address, category_id, session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours, created_at)
         VALUES (?, ?, ?, 'video', 50, '10000000', 2000, 24, ?)`,
      )
      .run(providerProfileId, `GPROVIDERPRE36${providerProfileId.replace(/-/g, "").toUpperCase()}`, categoryId, Date.now());
    const bookingId = randomBookingId();
    sqlite
      .prepare(
        `INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address, deposit_amount, cancel_deadline, created_at)
         VALUES (?, ?, 'GCLIENTPRE36', 'CTOKENPRE36', '1000000', ?, ?)`,
      )
      .run(bookingId, providerProfileId, Math.floor(Date.now() / 1000) + 3600, Date.now());

    // The migration under test: must add the five missing columns in place
    // (without touching the row already there) and create the new table.
    runMigrations(sqlite);

    const columns = sqlite.prepare(`PRAGMA table_info(bookings)`).all() as Array<{ name: string }>;
    for (const column of ["escrow_complete_tx_hash", "escrow_approve_tx_hash", "escrow_release_tx_hash", "escrow_dispute_tx_hash", "escrow_resolve_tx_hash"]) {
      assert.ok(columns.some((c) => c.name === column), `expected ${column} to exist after migration`);
    }
    const tables = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'escrow_dispute_openings'`).all();
    assert.equal(tables.length, 1, "escrow_dispute_openings must be created");

    const db = drizzle(sqlite, { schema });
    const booking = await getBookingById(db, bookingId);
    assert.equal(booking?.escrowCompleteTxHash, null);
    assert.equal(booking?.escrowApproveTxHash, null);
    assert.equal(booking?.escrowReleaseTxHash, null);
    assert.equal(booking?.escrowDisputeTxHash, null);
    assert.equal(booking?.escrowResolveTxHash, null);
    assert.equal(booking?.clientWalletAddress, "GCLIENTPRE36", "the pre-existing row must survive the migration");
  } finally {
    sqlite.close();
  }
});

test("runMigrations adds Story 3.7's two balance-payment columns to a bookings table created before it (ALTER, not a no-op CREATE)", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // The pre-3.7 DDL: Story 3.6's own shape (the five action tx-hash
    // columns already exist), but neither of Story 3.7's own two columns.
    sqlite.exec(`CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, parent_category_id TEXT
    )`);
    sqlite.exec(`CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL UNIQUE, category_id TEXT NOT NULL REFERENCES categories(id),
      display_name TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '', languages TEXT NOT NULL DEFAULT '[]', session_format TEXT NOT NULL,
      session_length_minutes INTEGER NOT NULL, price_amount TEXT NOT NULL, deposit_rate_bps INTEGER NOT NULL,
      cancellation_window_hours INTEGER NOT NULL, is_approved INTEGER NOT NULL DEFAULT 0,
      verified_session_count INTEGER NOT NULL DEFAULT 0, provider_cancellation_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE availability_slots (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      starts_at INTEGER NOT NULL, withdrawn_at INTEGER, created_at INTEGER NOT NULL,
      UNIQUE (provider_profile_id, starts_at)
    )`);
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', escrow_contract_id TEXT, slot_id TEXT REFERENCES availability_slots(id),
      hold_expires_at INTEGER, escrow_deploy_xdr TEXT, escrow_deploy_tx_hash TEXT, escrow_fund_tx_hash TEXT,
      deploy_submitted_at INTEGER, escrow_complete_tx_hash TEXT, escrow_approve_tx_hash TEXT, escrow_release_tx_hash TEXT,
      escrow_dispute_tx_hash TEXT, escrow_resolve_tx_hash TEXT, created_at INTEGER NOT NULL
    )`);

    const categoryId = randomUUID();
    sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, 'Consulting', ?)`).run(categoryId, `consulting-${categoryId}`);
    const providerProfileId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO provider_profiles
          (id, wallet_address, category_id, session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours, created_at)
         VALUES (?, ?, ?, 'video', 50, '10000000', 2000, 24, ?)`,
      )
      .run(providerProfileId, `GPROVIDERPRE37${providerProfileId.replace(/-/g, "").toUpperCase()}`, categoryId, Date.now());
    const bookingId = randomBookingId();
    sqlite
      .prepare(
        `INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address, deposit_amount, cancel_deadline, created_at)
         VALUES (?, ?, 'GCLIENTPRE37', 'CTOKENPRE37', '1000000', ?, ?)`,
      )
      .run(bookingId, providerProfileId, Math.floor(Date.now() / 1000) + 3600, Date.now());

    // The migration under test: must add the two missing columns in place,
    // without touching the row already there.
    runMigrations(sqlite);

    const columns = sqlite.prepare(`PRAGMA table_info(bookings)`).all() as Array<{ name: string }>;
    for (const column of ["balance_payment_built_hash", "balance_payment_tx_hash"]) {
      assert.ok(columns.some((c) => c.name === column), `expected ${column} to exist after migration`);
    }

    const db = drizzle(sqlite, { schema });
    const booking = await getBookingById(db, bookingId);
    assert.equal(booking?.balancePaymentBuiltHash, null);
    assert.equal(booking?.balancePaymentTxHash, null);
    assert.equal(booking?.clientWalletAddress, "GCLIENTPRE37", "the pre-existing row must survive the migration");
  } finally {
    sqlite.close();
  }
});

// The two tests below insert and select through the Drizzle table objects
// directly, for tables nothing else in the codebase reads or writes yet
// (provider_applications, reviews -- future stories' job). `migrations.ts`
// is hand-written DDL, an untyped string TypeScript never checks against
// `schema.ts`; only a real SQLite round trip through both declarations
// together can catch them drifting apart (a renamed or dropped DDL column
// leaves typecheck clean and would otherwise ship silently).

test("provider_applications round-trips through the Drizzle schema (DDL agrees with schema.ts)", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const id = randomUUID();
    await result.db.insert(providerApplications).values({
      id,
      walletAddress: "GAPPLICANTWALLET",
      name: "Jane Professional",
      title: "Licensed Therapist",
      categoryId,
      serviceDescription: "1:1 sessions",
      sessionFormat: "video",
      sessionLengthMinutes: 50,
      sessionPriceAmount: "10000000",
      depositRateBps: 2000,
      cancellationWindowHours: 24,
      createdAt: Date.now(),
    });

    const rows = await result.db.select().from(providerApplications).where(eq(providerApplications.id, id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.walletAddress, "GAPPLICANTWALLET");
    assert.equal(rows[0]?.categoryId, categoryId);
    assert.equal(rows[0]?.state, "pending");
  } finally {
    closeDatabase(result);
  }
});

test("reviews round-trips through the Drizzle schema (DDL agrees with schema.ts)", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    const id = randomUUID();
    await result.db.insert(reviews).values({
      id,
      bookingId,
      clientWalletAddress: "GCLIENTREVIEWWALLET",
      rating: 5,
      comment: "Great session",
      createdAt: Date.now(),
    });

    const rows = await result.db.select().from(reviews).where(eq(reviews.id, id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.bookingId, bookingId);
    assert.equal(rows[0]?.rating, 5);
    assert.equal(rows[0]?.comment, "Great session");
  } finally {
    closeDatabase(result);
  }
});

test("escrow_dispute_openings round-trips through the Drizzle schema, including a null suggested_outcome (DDL agrees with schema.ts)", async () => {
  const result = openTestDatabase();
  try {
    const { escrowDisputeOpenings } = await import("../src/db/schema.js");
    const bookingId = await seedBooking(result);
    await result.db.insert(escrowDisputeOpenings).values({
      bookingId,
      contractId: "CFAKECONTRACT",
      openedByWallet: "GOPENERWALLET",
      reason: "disagreement",
      suggestedOutcome: null,
      txHash: "dispute-tx-hash",
      openedAt: Date.now(),
    });

    const rows = await result.db.select().from(escrowDisputeOpenings).where(eq(escrowDisputeOpenings.bookingId, bookingId));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.reason, "disagreement");
    assert.equal(rows[0]?.suggestedOutcome, null);
    assert.equal(rows[0]?.openedByWallet, "GOPENERWALLET");
  } finally {
    closeDatabase(result);
  }
});

// ---------------------------------------------------------------------------
// Issue #263: file-backed databases -- concurrency, backup, integrity
// ---------------------------------------------------------------------------

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pactly-db-"));
}

function countCategories(path: string): number {
  const sqlite = new Database(path, { readonly: true });
  try {
    return (sqlite.prepare(`SELECT COUNT(*) AS n FROM categories`).get() as { n: number }).n;
  } finally {
    sqlite.close();
  }
}

function insertCategories(sqlite: Database.Database, prefix: string, count: number): void {
  const insert = sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, ?, ?)`);
  for (let i = 0; i < count; i += 1) insert.run(`${prefix}-${i}`, `${prefix} ${i}`, `${prefix}-${i}`);
}

test("a file database opens with write-ahead logging, a busy timeout and synchronous=NORMAL", () => {
  const directory = tempDir();
  try {
    const opened = openDatabase(join(directory, "pactly.db"), { busyTimeoutMs: 4_321 });
    try {
      assert.equal(opened.sqlite.pragma("journal_mode", { simple: true }), "wal");
      assert.equal(opened.sqlite.pragma("busy_timeout", { simple: true }), 4_321);
      assert.equal(opened.sqlite.pragma("synchronous", { simple: true }), 1);
    } finally {
      closeDatabase(opened);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("in-memory databases and the serverless ephemeral copy get no write-ahead log", () => {
  const memory = openDatabase(":memory:");
  try {
    assert.equal(memory.sqlite.pragma("journal_mode", { simple: true }), "memory");
  } finally {
    closeDatabase(memory);
  }
  const directory = tempDir();
  try {
    const path = join(directory, "copy.sqlite");
    // A file that was last opened by a server is in WAL mode on disk...
    closeDatabase(openDatabase(path));
    const ephemeral = openDatabase(path, { ephemeral: true });
    try {
      // ...and the ephemeral open takes it back to a single-file journal.
      assert.equal(ephemeral.sqlite.pragma("journal_mode", { simple: true }), "delete");
      insertCategories(ephemeral.sqlite, "e", 3);
    } finally {
      closeDatabase(ephemeral);
    }
    assert.equal(existsSync(`${path}-wal`), false);
    assert.equal(countCategories(path), 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("db.transaction() takes the write lock up front (IMMEDIATE), so a competing writer queues rather than failing halfway", () => {
  const directory = tempDir();
  try {
    const path = join(directory, "pactly.db");
    const a = openDatabase(path);
    const b = new Database(path, { timeout: 0 });
    try {
      a.db.transaction(() => {
        // Nothing written yet, but the lock is already ours.
        assert.throws(() => b.prepare("BEGIN IMMEDIATE").run(), /database is locked/);
      });
      b.prepare("BEGIN IMMEDIATE").run();
      b.prepare("ROLLBACK").run();
    } finally {
      b.close();
      closeDatabase(a);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("two processes reading then writing the same file concurrently both succeed", async () => {
  const directory = tempDir();
  const rows = 150;
  try {
    const path = join(directory, "pactly.db");
    const opened = openDatabase(path);
    const child = fork(join(import.meta.dirname, "fixtures", "concurrentWriter.ts"), [path, "child", String(rows)], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const messages: Array<{ ready?: boolean; written?: number; error?: string | null }> = [];
    const done = new Promise<{ written: number; error: string | null }>((resolve, reject) => {
      child.on("message", (message: { ready?: boolean; written?: number; error?: string | null }) => {
        messages.push(message);
        if (message.written !== undefined) resolve({ written: message.written, error: message.error ?? null });
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!messages.some((message) => message.written !== undefined)) reject(new Error(`writer exited with ${code}`));
      });
    });
    await new Promise<void>((resolve) => child.once("message", () => resolve()));
    child.send("go");
    let written = 0;
    let firstError: string | null = null;
    const insert = opened.sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, ?, ?)`);
    const count = opened.sqlite.prepare(`SELECT COUNT(*) AS n FROM categories`);
    for (let i = 0; i < rows; i += 1) {
      try {
        opened.db.transaction(() => {
          count.get();
          const settle = Date.now() + 1;
          while (Date.now() < settle) {
            // let the other process commit in between
          }
          insert.run(`parent-${i}`, `parent ${i}`, `parent-${i}`);
          const until = Date.now() + 3;
          while (Date.now() < until) {
            // hold the lock
          }
        });
        written += 1;
      } catch (error) {
        firstError ??= (error as Error).message;
      }
      if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    const childResult = await done;
    closeDatabase(opened);
    assert.equal(firstError, null);
    assert.equal(childResult.error, null);
    assert.equal(written, rows);
    assert.equal(childResult.written, rows);
    assert.equal(countCategories(path), rows * 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("closing checkpoints the write-ahead log into the main file", () => {
  const directory = tempDir();
  try {
    const path = join(directory, "pactly.db");
    const opened = openDatabase(path);
    insertCategories(opened.sqlite, "c", 200);
    assert.ok(statSync(`${path}-wal`).size > 0);
    closeDatabase(opened);
    assert.ok(!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0);
    assert.equal(countCategories(path), 200);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a backup taken during another connection's open write transaction is consistent and excludes the uncommitted rows", async () => {
  const directory = tempDir();
  try {
    const path = join(directory, "pactly.db");
    const writer = openDatabase(path);
    const reader = openDatabase(path);
    try {
      insertCategories(writer.sqlite, "committed", 50);
      writer.sqlite.prepare("BEGIN IMMEDIATE").run();
      insertCategories(writer.sqlite, "uncommitted", 500);
      const destination = join(directory, "backup.sqlite");
      await backupDatabase(reader.sqlite, destination);
      writer.sqlite.prepare("COMMIT").run();

      checkFileIntegrity(destination, { full: true });
      const backup = new Database(destination, { readonly: true });
      try {
        const ids = (backup.prepare(`SELECT id FROM categories ORDER BY id`).all() as Array<{ id: string }>).map((row) => row.id);
        assert.equal(ids.length, 50);
        assert.ok(ids.every((id) => id.startsWith("committed-")));
      } finally {
        backup.close();
      }
      assert.equal(countCategories(path), 550);
    } finally {
      closeDatabase(reader);
      closeDatabase(writer);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a backup that fails part-way leaves no partial file and keeps the earlier backups", async () => {
  const directory = tempDir();
  try {
    const opened = openDatabase(join(directory, "pactly.db"));
    try {
      const backups = join(directory, "backups");
      const first = await writeRotatingBackup(opened.sqlite, backups, 5, new Date("2026-01-01T00:00:00Z"));
      // The destination name is taken by a directory: the final rename fails.
      const blocked = join(backups, "blocked.sqlite");
      mkdirSync(blocked);
      await assert.rejects(backupDatabase(opened.sqlite, blocked));
      const left = readdirNames(backups);
      assert.deepEqual(left.sort(), [first.path.split("/").pop(), "blocked.sqlite"].sort());
    } finally {
      closeDatabase(opened);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function readdirNames(directory: string): string[] {
  return listBackups(directory)
    .map((path) => path.split("/").pop()!)
    .concat(existsSync(join(directory, "blocked.sqlite")) ? ["blocked.sqlite"] : []);
}

test("rotating backups keep only the newest N and never touch other files", async () => {
  const directory = tempDir();
  try {
    const opened = openDatabase(join(directory, "pactly.db"));
    const backups = join(directory, "backups");
    mkdirSync(backups);
    writeFileSync(join(backups, "notes.txt"), "keep me");
    try {
      for (let day = 1; day <= 5; day += 1) {
        await writeRotatingBackup(opened.sqlite, backups, 3, new Date(`2026-01-0${day}T12:00:00Z`));
      }
    } finally {
      closeDatabase(opened);
    }
    const names = listBackups(backups).map((path) => path.split("/").pop());
    assert.deepEqual(names, ["pactly-20260103T120000000Z.sqlite", "pactly-20260104T120000000Z.sqlite", "pactly-20260105T120000000Z.sqlite"]);
    assert.equal(readFileSync(join(backups, "notes.txt"), "utf8"), "keep me");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A closed, multi-page database file with a page in the middle overwritten. */
function corruptedDatabase(directory: string): string {
  const path = join(directory, "corrupt.db");
  const opened = openDatabase(path);
  insertCategories(opened.sqlite, "row", 3_000);
  closeDatabase(opened);
  const pageSize = 4_096;
  const pages = statSync(path).size / pageSize;
  const fd = openSync(path, "r+");
  try {
    const garbage = Buffer.alloc(pageSize, 0xa5);
    for (let page = Math.floor(pages / 2); page < Math.floor(pages / 2) + 3; page += 1) writeSync(fd, garbage, 0, pageSize, page * pageSize);
  } finally {
    closeSync(fd);
  }
  return path;
}

test("a corrupted file fails the integrity check", () => {
  const directory = tempDir();
  try {
    const path = corruptedDatabase(directory);
    assert.throws(() => checkFileIntegrity(path), IntegrityCheckError);
    const notADatabase = join(directory, "junk.db");
    writeFileSync(notADatabase, "not a database at all");
    assert.throws(() => checkFileIntegrity(notADatabase), IntegrityCheckError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the runner's scheduled integrity check reports a damaged database, and its backup tick writes backups", async () => {
  const directory = tempDir();
  try {
    const sound = openDatabase(join(directory, "sound.db"));
    const backups = join(directory, "backups");
    const failures: IntegrityCheckError[] = [];
    const runner = startRunner(sound.db, {
      log: () => undefined,
      reconcilerConfigComplete: () => false,
      reconcilerIntervalMs: 60_000,
      holdExpiryIntervalMs: 60_000,
      maintenance: { sqlite: sound.sqlite, backupDir: backups, backupIntervalMs: 10, backupKeep: 2, integrityIntervalMs: 10, onIntegrityFailure: (error) => failures.push(error) },
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    await runner.stop();
    assert.deepEqual(failures, []);
    assert.equal(listBackups(backups).length, 2);

    const damagedPath = corruptedDatabase(directory);
    const damaged = new Database(damagedPath);
    const seen: IntegrityCheckError[] = [];
    const watcher = startRunner(sound.db, {
      log: () => undefined,
      reconcilerConfigComplete: () => false,
      reconcilerIntervalMs: 60_000,
      holdExpiryIntervalMs: 60_000,
      maintenance: { sqlite: damaged, integrityIntervalMs: 10, onIntegrityFailure: (error) => seen.push(error) },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await watcher.stop();
    damaged.close();
    // The runner keeps its job leases in this database, so it closes last.
    closeDatabase(sound);
    assert.ok(seen.length > 0, "the damaged database must be reported");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restore verifies the backup, keeps the replaced file, and upgrades a backup from an older schema", async () => {
  const directory = tempDir();
  try {
    const live = join(directory, "pactly.db");
    const source = openDatabase(join(directory, "source.db"));
    insertCategories(source.sqlite, "backed-up", 7);
    // An older version's schema: a column added since is missing.
    source.sqlite.exec(`ALTER TABLE bookings DROP COLUMN client_reminder_silenced`);
    const backup = join(directory, "backup.sqlite");
    await backupDatabase(source.sqlite, backup);
    closeDatabase(source);

    const current = openDatabase(live);
    insertCategories(current.sqlite, "live", 2);
    closeDatabase(current);

    const { previousPath } = restoreDatabase(backup, live, new Date("2026-02-01T00:00:00Z"));
    assert.ok(previousPath && existsSync(previousPath));
    assert.equal(countCategories(previousPath!), 2);
    assert.equal(countCategories(live), 7);
    const restored = new Database(live, { readonly: true });
    try {
      const columns = (restored.prepare(`PRAGMA table_info(bookings)`).all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(columns.includes("client_reminder_silenced"), "the older backup must be migrated forward");
    } finally {
      restored.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restore refuses a corrupt backup, a newer-schema backup, and a database a running server holds -- leaving the live file untouched", async () => {
  const directory = tempDir();
  try {
    const live = join(directory, "pactly.db");
    const current = openDatabase(live);
    insertCategories(current.sqlite, "live", 3);
    closeDatabase(current);
    const before = readFileSync(live);

    assert.throws(() => restoreDatabase(corruptedDatabase(directory), live), IntegrityCheckError);

    const newer = openDatabase(join(directory, "newer.db"));
    newer.sqlite.exec(`ALTER TABLE bookings ADD COLUMN from_the_future TEXT`);
    newer.sqlite.exec(`CREATE TABLE future_things (id TEXT PRIMARY KEY)`);
    closeDatabase(newer);
    assert.throws(() => restoreDatabase(join(directory, "newer.db"), live), (error: unknown) => {
      assert.ok(error instanceof NewerSchemaError);
      assert.deepEqual([...error.unknown].sort(), ["column bookings.from_the_future", "table future_things"]);
      return true;
    });

    const good = openDatabase(join(directory, "good.db"));
    closeDatabase(good);
    const lock = acquireServerLock(live);
    try {
      assert.throws(() => restoreDatabase(join(directory, "good.db"), live), DatabaseInUseError);
    } finally {
      lock.release();
    }
    assert.ok(readFileSync(live).equals(before));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #260: versioned, ordered migrations
// ---------------------------------------------------------------------------

function tableNames(sqlite: Database.Database): Set<string> {
  return new Set(
    (sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name: string }>).map((row) => row.name),
  );
}

function columnInfo(sqlite: Database.Database, table: string): Map<string, { notnull: number; dflt_value: unknown; pk: number }> {
  const info = new Map<string, { notnull: number; dflt_value: unknown; pk: number }>();
  for (const row of sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
  }>) {
    info.set(row.name, { notnull: row.notnull, dflt_value: row.dflt_value, pk: row.pk });
  }
  return info;
}

function drizzleTables() {
  const tables: Array<{ name: string; columns: Array<{ name: string; notNull: boolean; hasDefault: boolean }> }> = [];
  for (const value of Object.values(schema)) {
    if (!is(value, SQLiteTable)) continue;
    const config = getTableConfig(value);
    tables.push({
      name: config.name,
      columns: config.columns.map((column) => ({
        name: column.name,
        notNull: Boolean(column.notNull),
        hasDefault: Boolean(column.hasDefault),
      })),
    });
  }
  return tables;
}

test("a fresh database is migrated to the latest version and carries every table", () => {
  const result = openTestDatabase();
  try {
    assert.equal(getVersion(result.sqlite), LATEST, "fresh database is stamped at the latest version");
    const tables = tableNames(result.sqlite);
    for (const drizzleTable of drizzleTables()) {
      assert.ok(tables.has(drizzleTable.name), `missing table ${drizzleTable.name}`);
    }
    // The baseline migration creates every table from schema.ts.
    assert.ok(tables.has("bookings"));
    assert.ok(tables.has("audit_log"));
    assert.ok(tables.has("schema_version"), "the schema_version bookkeeping table exists");
    // Indexes from the baseline are present.
    const indexes = new Set(
      (result.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
        .all() as Array<{ name: string }>).map((row) => row.name),
    );
    assert.ok(indexes.has("idx_bookings_open_escrow"));
    assert.ok(indexes.has("idx_provider_profiles_discoverable"));
  } finally {
    closeDatabase(result);
  }
});

test("an old-fixture database with no version table is stamped and upgraded without losing objects", async () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    // A pre-versioning database: an old bookings shape (pre-Story 2.6) with
    // none of the later columns and no schema_version table at all.
    sqlite.exec(`CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE)`);
    sqlite.exec(`CREATE TABLE provider_profiles (
      id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL UNIQUE, category_id TEXT NOT NULL REFERENCES categories(id),
      bio TEXT NOT NULL DEFAULT '', session_format TEXT NOT NULL, session_length_minutes INTEGER NOT NULL,
      price_amount TEXT NOT NULL, deposit_rate_bps INTEGER NOT NULL, cancellation_window_hours INTEGER NOT NULL,
      is_approved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    )`);
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', created_at INTEGER NOT NULL
    )`);

    const categoryId = randomUUID();
    sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, 'Consulting', ?)`).run(categoryId, `c-${categoryId}`);
    const providerProfileId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO provider_profiles
          (id, wallet_address, category_id, session_format, session_length_minutes, price_amount, deposit_rate_bps, cancellation_window_hours, created_at)
         VALUES (?, ?, ?, 'video', 50, '10000000', 2000, 24, ?)`,
      )
      .run(providerProfileId, `GPROVIDER${providerProfileId.replace(/-/g, "").toUpperCase()}`, categoryId, Date.now());
    const bookingId = randomBookingId();
    sqlite
      .prepare(
        `INSERT INTO bookings (id, provider_profile_id, client_wallet_address, token_address, deposit_amount, cancel_deadline, created_at)
         VALUES (?, ?, 'GCLIENTOLD', 'CTOKENOLD', '1000000', ?, ?)`,
      )
      .run(bookingId, providerProfileId, Math.floor(Date.now() / 1000) + 3600, Date.now());

    runMigrations(sqlite);

    // Stamped at the latest version, and every baseline column is present.
    assert.equal(getVersion(sqlite), LATEST);
    for (const column of [
      "escrow_contract_id",
      "client_reminder_silenced",
      "escrow_entry_archived",
      "intake_answers",
    ]) {
      assert.ok(hasColumn(sqlite, "bookings", column), `expected ${column} to be added by the baseline migration`);
    }
    // The pre-existing row survives unchanged.
    const db = drizzle(sqlite, { schema });
    const booking = await getBookingById(db, bookingId);
    assert.equal(booking?.clientWalletAddress, "GCLIENTOLD", "the pre-existing row must survive the migration");
  } finally {
    sqlite.close();
  }
});

test("an old-fixture database already stamped at version 1 is self-healed, not re-stamped", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(`CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE)`);
    // A realistic pre-versioning bookings shape (pre-3.4): every column the
    // baseline indexes reference is present, but a later-added column is not.
    sqlite.exec(`CREATE TABLE bookings (
      id TEXT PRIMARY KEY, provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
      client_wallet_address TEXT NOT NULL, token_address TEXT NOT NULL, deposit_amount TEXT NOT NULL,
      balance_amount TEXT NOT NULL DEFAULT '0', cancel_deadline INTEGER NOT NULL, escrow_state TEXT,
      balance_state TEXT NOT NULL DEFAULT 'unpaid', escrow_contract_id TEXT,
      slot_id TEXT REFERENCES availability_slots(id), hold_expires_at INTEGER,
      escrow_deploy_xdr TEXT, escrow_deploy_tx_hash TEXT, deploy_submitted_at INTEGER,
      created_at INTEGER NOT NULL
    )`);
    // Simulate a database that was already stamped at version 1 by an earlier release.
    sqlite.exec(`CREATE TABLE schema_version (version INTEGER NOT NULL)`);
    sqlite.exec(`INSERT INTO schema_version (version) VALUES (1)`);

    runMigrations(sqlite);

    // Brought to the latest version, and the missing later column was added by self-heal.
    assert.equal(getVersion(sqlite), LATEST);
    assert.ok(hasColumn(sqlite, "bookings", "client_reminder_silenced"));
    assert.ok(hasColumn(sqlite, "bookings", "escrow_entry_archived"));
    assert.ok(hasColumn(sqlite, "bookings", "swap_quote_path"), "pending swap-path migration added its column");
    assert.ok(hasColumn(sqlite, "bookings", "swap_max_send_amount"));
    assert.ok(hasColumn(sqlite, "bookings", "swap_expires_at"));
    assert.ok(hasColumn(sqlite, "bookings", "swap_built_hash"));
    assert.ok(tableNames(sqlite).has("cache_entries"), "pending cache migration created its table");
  } finally {
    sqlite.close();
  }
});

test("a failing migration step rolls back to the previous version", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
    sqlite.exec(`INSERT INTO schema_version (version) VALUES (1)`);

    const failing: Migration = {
      version: 2,
      up: (inner) => {
        inner.exec(`CREATE TABLE should_not_exist (id TEXT PRIMARY KEY)`);
        throw new Error("migration boom");
      },
    };
    assert.throws(() => runMigration(sqlite, failing), /migration boom/);

    // Rolled back: the table never landed and the version did not advance.
    assert.equal(getVersion(sqlite), 1);
    const leftover = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_not_exist'`)
      .all();
    assert.equal(leftover.length, 0, "a failed migration step leaves nothing behind");
  } finally {
    sqlite.close();
  }
});

test("a database newer than this code refuses to open with a clear error", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
    sqlite.exec(`INSERT INTO schema_version (version) VALUES (${LATEST + 1})`);
    assert.throws(
      () => runMigrations(sqlite),
      (error: unknown) => {
        assert.ok(error instanceof NewerDatabaseError, "expected a NewerDatabaseError");
        assert.equal((error as NewerDatabaseError).databaseVersion, LATEST + 1);
        assert.equal((error as NewerDatabaseError).latest, LATEST);
        assert.ok(
          /database is at schema version/.test((error as Error).message),
          "the error names both versions",
        );
        return true;
      },
    );
  } finally {
    sqlite.close();
  }
});

test("the migrated database matches Drizzle schema.ts: tables, columns, nullability and defaults", () => {
  const result = openTestDatabase();
  try {
    const actualTables = tableNames(result.sqlite);
    for (const drizzleTable of drizzleTables()) {
      assert.ok(
        actualTables.has(drizzleTable.name),
        `table ${drizzleTable.name} declared in schema.ts is missing from the migrated database`,
      );
      const actualColumns = columnInfo(result.sqlite, drizzleTable.name);
      const expectedNames = new Set(drizzleTable.columns.map((column) => column.name));
      assert.deepEqual(
        [...actualColumns.keys()].sort(),
        [...expectedNames].sort(),
        `column names for ${drizzleTable.name}`,
      );
      for (const column of drizzleTable.columns) {
        const actual = actualColumns.get(column.name);
        assert.ok(actual, `column ${drizzleTable.name}.${column.name} exists`);
        // SQLite's `PRAGMA table_info` reports notnull=0 / dflt_value=null for
        // PRIMARY KEY columns even though they're effectively non-nullable and
        // auto-assigned rowids -- skip those checks for them.
        if (actual.pk === 0) {
          assert.equal(
            actual.notnull,
            column.notNull ? 1 : 0,
            `${drizzleTable.name}.${column.name} nullability`,
          );
          assert.equal(
            actual.dflt_value !== null,
            column.hasDefault,
            `${drizzleTable.name}.${column.name} default presence`,
          );
        }
      }
    }
  } finally {
    closeDatabase(result);
  }
});
