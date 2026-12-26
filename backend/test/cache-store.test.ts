/**
 * Issue #259: tests for `AnchorCacheStore` -- a DB-backed, stale-while-revalidate
 * cache for anchor discovery and price data.
 *
 * Uses an injected clock (`now`) so freshness/stale/expiry boundaries are
 * deterministic, and a real (but temporary) SQLite database so the
 * in-memory front layer and the DB backing are both exercised.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runMigrations } from "../src/db/migrations.js";
import { AnchorCacheStore, refreshAndStore } from "../src/cache/store.js";

function makeStore(): { store: AnchorCacheStore; sqlite: Database.Database; directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "pactly-cache-"));
  const path = join(directory, "cache.db");
  const sqlite = new Database(path);
  runMigrations(sqlite);
  return { store: new AnchorCacheStore(sqlite), sqlite, directory };
}

function cleanup({ sqlite, directory }: { sqlite: Database.Database; directory: string }): void {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
}

test("a fresh hit is served directly and is not stale", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    store.store("key:1", JSON.stringify({ value: "cached" }), 60_000, 300_000, now);
    const lookup = store.lookup("key:1", now);
    assert.ok(lookup, "fresh entry should be found");
    assert.equal(lookup.stale, false, "within freshness window is not stale");
    assert.equal(lookup.ageMs, 0, "just-stored entry has zero age");
    assert.equal(JSON.parse(lookup.value!).value, "cached");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("a stale hit is served immediately and is marked stale", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    // fresh_for_ms = 60s, max_stale_ms = 300s. At +100s: stale but not expired.
    store.store("key:1", JSON.stringify({ value: "stored" }), 60_000, 300_000, now);
    const lookup = store.lookup("key:1", now + 100_000);
    assert.ok(lookup, "stale entry should still be found");
    assert.equal(lookup.stale, true, "past freshness window is stale");
    assert.equal(lookup.ageMs, 100_000);
    assert.equal(store.refreshing("key:1"), false, "not yet refreshing");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("an expired miss returns undefined", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    // fresh_for_ms = 60s, max_stale_ms = 60s. At +130s: expired (60+60=120 < 130).
    store.store("key:1", JSON.stringify({ value: "old" }), 60_000, 60_000, now);
    const lookup = store.lookup("key:1", now + 130_000);
    assert.equal(lookup, undefined, "expired entry is not returned");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("a missing key returns undefined", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    assert.equal(store.lookup("key:missing", now), undefined);
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("concurrent stale hits coalesce into a single refresh", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    store.store("key:1", JSON.stringify({ value: "old" }), 60_000, 300_000, now);

    const first = store.lookup("key:1", now + 100_000);
    assert.ok(first && first.stale);
    assert.equal(store.refreshing("key:1"), false, "first hit is not refreshing yet");

    // First caller begins the refresh.
    store.beginRefresh("key:1");
    assert.equal(store.refreshing("key:1"), true, "after beginRefresh, key is refreshing");

    // Second caller sees the key is already refreshing and does not start another.
    const second = store.lookup("key:1", now + 100_000);
    assert.ok(second && second.stale);
    assert.equal(store.refreshing("key:1"), true, "still refreshing for the second hit");

    store.endRefresh("key:1");
    assert.equal(store.refreshing("key:1"), false, "after endRefresh, key is no longer refreshing");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("a failed refresh keeps serving the stale value and clears refreshing", async () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    store.store("key:1", JSON.stringify({ value: "stale-good" }), 60_000, 300_000, now);

    // Background refresh that fails.
    const result = await refreshAndStore({
      key: "key:1",
      fetch: async () => {
        throw new Error("anchor is down");
      },
      serialize: JSON.stringify,
      deserialize: JSON.parse,
      freshForMs: 60_000,
      maxStaleMs: 300_000,
      store,
      now: () => now,
    });
    assert.equal(result, undefined, "failed fetch returns undefined");

    // The refreshing mark is cleared so a later hit can retry.
    assert.equal(store.refreshing("key:1"), false, "refreshing cleared after failed refresh");

    // The stale value is still served.
    const lookup = store.lookup("key:1", now + 100_000);
    assert.ok(lookup);
    assert.equal(lookup.stale, true);
    assert.equal(JSON.parse(lookup.value!).value, "stale-good");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("an invalid value does not replace a good entry", async () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    store.store("key:1", JSON.stringify({ rate: "41.20" }), 60_000, 300_000, now);

    // A refresh that produces a clearly invalid value (zero rate) is rejected.
    const result = await refreshAndStore({
      key: "key:1",
      fetch: async () => ({ rate: "0" }),
      serialize: JSON.stringify,
      deserialize: JSON.parse,
      isValid: (entry: { rate: string }) => entry.rate !== "0",
      freshForMs: 60_000,
      maxStaleMs: 300_000,
      store,
      now: () => now,
    });
    assert.equal(result, undefined, "invalid value is not stored");

    // The good entry is preserved.
    const lookup = store.lookup("key:1", now + 100_000);
    assert.ok(lookup);
    assert.equal(JSON.parse(lookup.value!).rate, "41.20");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("invalidatePrefix removes all matching keys and leaves others", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    store.store("rate:TRY", JSON.stringify({ rate: "41.20" }), 60_000, 300_000, now);
    store.store("sep38:config", JSON.stringify({ quoteServer: "https://example.com" }), 60_000, 300_000, now);
    store.store("usdc:asset", JSON.stringify({ code: "USDC" }), 60_000, 300_000, now);
    store.store("other:key", JSON.stringify({ value: "keep" }), 60_000, 300_000, now);

    store.invalidatePrefix("rate:");

    assert.equal(store.lookup("rate:TRY", now), undefined, "rate: key is invalidated");
    assert.ok(store.lookup("sep38:config", now), "sep38: key is untouched");
    assert.ok(store.lookup("usdc:asset", now), "usdc: key is untouched");
    assert.ok(store.lookup("other:key", now), "other: key is untouched");
  } finally {
    cleanup({ sqlite, directory });
  }
});

test("a store persists across instances: reload from DB on new store", () => {
  const directory = mkdtempSync(join(tmpdir(), "pactly-cache-"));
  const path = join(directory, "cache.db");
  const now = 1_700_000_000_000;
  let sqlite1: Database.Database | undefined;
  let sqlite2: Database.Database | undefined;
  try {
    // First instance: store a value.
    sqlite1 = new Database(path);
    runMigrations(sqlite1);
    const store1 = new AnchorCacheStore(sqlite1);
    store1.store("key:1", JSON.stringify({ value: "persisted" }), 60_000, 300_000, now);

    // Second instance: reloads from DB.
    sqlite2 = new Database(path);
    const store2 = new AnchorCacheStore(sqlite2);
    const lookup = store2.lookup("key:1", now);
    assert.ok(lookup, "value survived across store instances via the DB");
    assert.equal(JSON.parse(lookup.value!).value, "persisted");
    assert.equal(lookup.stale, false, "freshness preserved from stored timestamp");
  } finally {
    sqlite1?.close();
    sqlite2?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clock moving backwards does not expire entries", () => {
  const { store, sqlite, directory } = makeStore();
  try {
    const now = 1_700_000_000_000;
    store.store("key:1", JSON.stringify({ value: "stored" }), 60_000, 300_000, now);
    // Clock jumps backwards by an hour -- the entry is still fresh.
    const lookup = store.lookup("key:1", now - 3_600_000);
    assert.ok(lookup);
    assert.equal(lookup.stale, false, "backwards clock keeps entry fresh");
    assert.equal(lookup.ageMs, 0, "age clamped to zero on backwards clock");
  } finally {
    cleanup({ sqlite, directory });
  }
});
