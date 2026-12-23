/**
 * Issue #262: the serverless entry's restore/persist (`api/storage.ts`),
 * driven with an in-memory object store standing in for Vercel Blob.
 * Overlap between requests is forced deterministically: each test holds
 * one request's run open until the others have started, so the conditional
 * upload's conflict path is exercised every time, not by luck.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import {
  acquireLease,
  CorruptSnapshotError,
  PreconditionFailedError,
  runPersisted,
  StateNotSavedError,
  trackExternalCalls,
  type ObjectStore,
  type StoredObject,
  type WriteCondition,
} from "../../api/storage.js";
import { changesetFromJson, changesetToJson, diffDatabases } from "../../api/changeset.js";
import { getSlotByProviderAndStart, replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { insertBookingHoldIfSlotFree } from "../src/db/bookings.js";
import { closeDatabase, openDatabase } from "../src/db/client.js";
import { seedProviderProfile } from "./helpers.js";

const KEY = "pactly/state.sqlite";

/** Vercel Blob's contract, in memory: versioned objects and conditional
 * writes. `beforePut`/`failPut` let a test interleave or break uploads. */
class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  readonly puts: string[] = [];
  private counter = 0;
  beforePut?: (key: string) => Promise<void> | void;
  failPut?: (key: string) => Error | undefined;
  failGet?: (key: string) => Error | undefined;

  async get(key: string): Promise<StoredObject | null> {
    await Promise.resolve();
    const error = this.failGet?.(key);
    if (error) throw error;
    const stored = this.objects.get(key);
    return stored ? { bytes: Uint8Array.from(stored.bytes), version: stored.version } : null;
  }

  async put(key: string, bytes: Uint8Array, condition: WriteCondition): Promise<{ version: string }> {
    await this.beforePut?.(key);
    const error = this.failPut?.(key);
    if (error) throw error;
    const current = this.objects.get(key);
    const holds = "ifAbsent" in condition ? current === undefined : current?.version === condition.ifVersion;
    if (!holds) throw new PreconditionFailedError(key);
    const version = `v${++this.counter}`;
    this.objects.set(key, { bytes: Uint8Array.from(bytes), version });
    this.puts.push(key);
    return { version };
  }

  databasePuts(): number {
    return this.puts.filter((key) => key === KEY).length;
  }
}

function workDir(): string {
  return mkdtempSync(join(tmpdir(), "pactly-api-storage-"));
}

/** Migrates the database, as the handler's setup does. */
async function migrate(path: string): Promise<void> {
  closeDatabase(openDatabase(path));
}

/** A promise that resolves once `count` callers have arrived. */
function barrier(count: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => (release = resolve));
  return async () => {
    arrived += 1;
    if (arrived >= count) release();
    await all;
  };
}

function insertCategory(path: string, id: string): void {
  const db = new Database(path);
  try {
    db.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, ?, ?)`).run(id, id, id);
  } finally {
    db.close();
  }
}

function storedRows<T>(store: MemoryStore, sql: string): T[] {
  const directory = workDir();
  try {
    const path = join(directory, "read.sqlite");
    const stored = store.objects.get(KEY);
    assert.ok(stored, "nothing stored");
    writeFileSync(path, stored.bytes);
    const db = new Database(path, { readonly: true });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}


/** A store already holding a migrated database (an existing deployment). */
async function seededStore(prepare?: (path: string) => Promise<void> | void): Promise<MemoryStore> {
  const store = new MemoryStore();
  const directory = workDir();
  try {
    const path = join(directory, "seed.sqlite");
    await migrate(path);
    await prepare?.(path);
    store.objects.set(KEY, { bytes: readFileSync(path), version: "v0" });
    return store;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function categoryIds(store: MemoryStore): string[] {
  return storedRows<{ id: string }>(store, `SELECT id FROM categories ORDER BY id`).map((row) => row.id);
}

test("two overlapping writers both keep their changes: the later upload fails its condition and replays", async () => {
  const store = await seededStore();
  const bothRunning = barrier(2);
  const directories = [workDir(), workDir()];
  const executions = { a: 0, b: 0 };
  try {
    const [a, b] = await Promise.all(
      (["a", "b"] as const).map((name, index) =>
        runPersisted({
          store,
          key: KEY,
          workDir: directories[index]!,
          setup: migrate,
          execute: async (path, attempt) => {
            executions[name] += 1;
            if (attempt === 1) await bothRunning();
            insertCategory(path, `category-${name}`);
            return name;
          },
        }),
      ),
    );
    assert.deepEqual(categoryIds(store), ["category-a", "category-b"]);
    assert.deepEqual([a!.attempts, b!.attempts].sort(), [1, 2]);
    assert.equal(a!.outcome, "persisted");
    assert.equal(b!.outcome, "persisted");
    assert.equal(executions.a + executions.b, 3);
  } finally {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  }
});

test("three overlapping writers all keep their changes", async () => {
  const store = await seededStore();
  const allRunning = barrier(3);
  const directories = [workDir(), workDir(), workDir()];
  try {
    const runs = await Promise.all(
      ["a", "b", "c"].map((name, index) =>
        runPersisted({
          store,
          key: KEY,
          workDir: directories[index]!,
          setup: migrate,
          execute: async (path, attempt) => {
            if (attempt === 1) await allRunning();
            insertCategory(path, `category-${name}`);
          },
        }),
      ),
    );
    assert.deepEqual(categoryIds(store), ["category-a", "category-b", "category-c"]);
    assert.deepEqual(runs.map((run) => run.attempts).sort(), [1, 2, 3]);
  } finally {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed upload condition replays the request against the newer database", async () => {
  const store = await seededStore();
  const directory = workDir();
  let interfered = false;
  // Another instance uploads between this request's download and upload.
  store.beforePut = async (key) => {
    if (key !== KEY || interfered) return;
    interfered = true;
    const other = join(directory, "other.sqlite");
    writeFileSync(other, store.objects.get(KEY)!.bytes);
    insertCategory(other, "category-other");
    store.objects.set(KEY, { bytes: readFileSync(other), version: "v-other" });
  };
  try {
    const seen: string[][] = [];
    const run = await runPersisted({
      store,
      key: KEY,
      workDir: directory,
      execute: async (path) => {
        const db = new Database(path);
        seen.push((db.prepare(`SELECT id FROM categories`).all() as Array<{ id: string }>).map((row) => row.id));
        db.close();
        insertCategory(path, "category-mine");
      },
    });
    assert.equal(run.attempts, 2);
    assert.deepEqual(seen, [[], ["category-other"]], "the replay must start from the newer database");
    assert.deepEqual(categoryIds(store), ["category-mine", "category-other"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a read-only request uploads nothing", async () => {
  const store = await seededStore();
  const directory = workDir();
  try {
    const run = await runPersisted({
      store,
      key: KEY,
      workDir: directory,
      setup: migrate,
      lease: false,
      execute: async (path) => {
        const db = new Database(path);
        const rows = db.prepare(`SELECT COUNT(*) AS n FROM bookings`).get();
        db.close();
        return rows;
      },
    });
    assert.equal(run.outcome, "unchanged");
    assert.deepEqual(store.puts, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a corrupt or truncated download is rejected and nothing is uploaded over it", async () => {
  const valid = await seededStore();
  const bytes = valid.objects.get(KEY)!.bytes;
  const corruptions: Array<[string, Uint8Array]> = [
    ["not a database", Buffer.from("<html>502 Bad Gateway</html>")],
    ["empty", new Uint8Array()],
    ["truncated", bytes.subarray(0, bytes.length - 1024)],
  ];
  for (const [label, corrupt] of corruptions) {
    const store = new MemoryStore();
    store.objects.set(KEY, { bytes: corrupt, version: "v0" });
    const directory = workDir();
    let executed = false;
    try {
      await assert.rejects(
        runPersisted({
          store,
          key: KEY,
          workDir: directory,
          setup: migrate,
          execute: async (path) => {
            executed = true;
            insertCategory(path, "x");
          },
        }),
        CorruptSnapshotError,
        label,
      );
      assert.equal(executed, false, label);
      assert.deepEqual(store.puts, [], label);
      assert.equal(store.objects.get(KEY)!.bytes, corrupt, label);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("first deployment: a missing database is created once, only if still absent", async () => {
  const store = new MemoryStore();
  const directories = [workDir(), workDir()];
  const bothRunning = barrier(2);
  try {
    // Two cold starts at once: both set up a new database; one wins the
    // "only if absent" write, the other starts again from the winner's.
    const runs = await Promise.all(
      ["a", "b"].map((name, index) =>
        runPersisted({
          store,
          key: KEY,
          workDir: directories[index]!,
          setup: async (path) => {
            await migrate(path);
            await bothRunning();
          },
          execute: async (path) => insertCategory(path, `category-${name}`),
        }),
      ),
    );
    assert.deepEqual(categoryIds(store), ["category-a", "category-b"]);
    assert.ok(runs.every((run) => run.outcome === "persisted"));
  } finally {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  }
});

async function withLocalServer<T>(fn: (origin: string) => Promise<T>): Promise<T> {
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** An outgoing POST through `http.request` -- the path axios (and so the
 * Stellar SDK) takes. */
function postViaHttp(origin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}/submit`, { method: "POST" }, (res) => {
      res.resume();
      res.on("end", () => resolve());
    });
    req.on("error", reject);
    req.end("tx");
  });
}

test("outgoing calls are attributed to the request that made them; only non-GET calls count", async () => {
  await withLocalServer(async (origin) => {
    const reads = await trackExternalCalls(async () => {
      await fetch(`${origin}/read`);
    });
    assert.deepEqual(reads.unsafeCalls, []);
    const [viaFetch, viaHttp, idle] = await Promise.all([
      trackExternalCalls(() => fetch(`${origin}/submit`, { method: "POST", body: "tx" }).then((r) => r.text())),
      trackExternalCalls(() => postViaHttp(origin)),
      trackExternalCalls(async () => undefined),
    ]);
    assert.equal(viaFetch.unsafeCalls.length, 1);
    assert.match(viaFetch.unsafeCalls[0]!, /^POST /);
    assert.equal(viaHttp.unsafeCalls.length, 1);
    assert.deepEqual(idle.unsafeCalls, []);
  });
});

test("a request that already called an external service is never replayed: its recorded changes are merged", async () => {
  await withLocalServer(async (origin) => {
    const store = await seededStore();
    const bothRunning = barrier(2);
    const directories = [workDir(), workDir()];
    let externalRuns = 0;
    try {
      const [external, plain] = await Promise.all([
        runPersisted({
          store,
          key: KEY,
          workDir: directories[0]!,
          requestId: "external-request",
          execute: async (path) => {
            externalRuns += 1;
            await postViaHttp(origin);
            insertCategory(path, "category-external");
            await bothRunning();
            // Let the other request upload first.
            await new Promise((resolve) => setTimeout(resolve, 50));
          },
        }),
        runPersisted({
          store,
          key: KEY,
          workDir: directories[1]!,
          execute: async (path) => {
            insertCategory(path, "category-plain");
            await bothRunning();
          },
        }),
      ]);
      assert.equal(externalRuns, 1, "the external call must not be repeated");
      assert.equal(external.outcome, "merged");
      assert.equal(plain.outcome, "persisted");
      assert.deepEqual(categoryIds(store), ["category-external", "category-plain"]);
      const record = JSON.parse(Buffer.from(store.objects.get(`${KEY}.outcomes/external-request.json`)!.bytes).toString()) as {
        status: string;
      };
      assert.equal(record.status, "applied");
    } finally {
      for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("a recorded outcome that conflicts with the newer write is reported, recorded, and not applied", async () => {
  await withLocalServer(async (origin) => {
    const store = await seededStore((path) => insertCategory(path, "shared"));
    const bothRunning = barrier(2);
    const directories = [workDir(), workDir()];
    const rename = (path: string, name: string) => {
      const db = new Database(path);
      db.prepare(`UPDATE categories SET name = ? WHERE id = 'shared'`).run(name);
      db.close();
    };
    try {
      const results = await Promise.allSettled([
        runPersisted({
          store,
          key: KEY,
          workDir: directories[0]!,
          requestId: "conflicting",
          execute: async (path) => {
            await postViaHttp(origin);
            rename(path, "from-external");
            await bothRunning();
            await new Promise((resolve) => setTimeout(resolve, 50));
          },
        }),
        runPersisted({
          store,
          key: KEY,
          workDir: directories[1]!,
          execute: async (path) => {
            rename(path, "from-plain");
            await bothRunning();
          },
        }),
      ]);
      assert.equal(results[0].status, "rejected");
      const reason = (results[0] as PromiseRejectedResult).reason as StateNotSavedError;
      assert.ok(reason instanceof StateNotSavedError);
      assert.equal(reason.retryable, false);
      assert.equal(results[1].status, "fulfilled");
      assert.deepEqual(storedRows(store, `SELECT name FROM categories WHERE id = 'shared'`), [{ name: "from-plain" }]);
      const record = JSON.parse(Buffer.from(store.objects.get(`${KEY}.outcomes/conflicting.json`)!.bytes).toString()) as {
        status: string;
      };
      assert.equal(record.status, "conflict");
    } finally {
      for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("a storage outage after an external call fails the request and logs which tables changed, without row data", async () => {
  await withLocalServer(async (origin) => {
    const store = await seededStore();
    store.failPut = () => new Error("service unavailable");
    const logged: string[] = [];
    const directory = workDir();
    try {
      await assert.rejects(
        runPersisted({
          store,
          key: KEY,
          workDir: directory,
          log: (message) => logged.push(message),
          execute: async (path) => {
            await postViaHttp(origin);
            insertCategory(path, "category-lost-upload");
          },
        }),
        (error: unknown) => error instanceof StateNotSavedError && !error.retryable,
      );
      assert.ok(logged.some((line) => line.includes("categories(+1")), logged.join("\n"));
      assert.ok(!logged.some((line) => line.includes("category-lost-upload")), logged.join("\n"));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("a storage outage before any external call fails the request as retryable, with nothing to recover", async () => {
  const store = await seededStore();
  store.failPut = () => new Error("service unavailable");
  const directory = workDir();
  try {
    await assert.rejects(
      runPersisted({ store, key: KEY, workDir: directory, execute: async (path) => insertCategory(path, "x") }),
      (error: unknown) => error instanceof StateNotSavedError && error.retryable,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a replay that would run past the function's time limit is not started; the request fails instead", async () => {
  const store = await seededStore();
  let clock = 0;
  store.beforePut = (key) => {
    if (key !== KEY) return;
    clock += 30_000; // the upload took long, and someone else won it
    const current = store.objects.get(KEY)!;
    store.objects.set(KEY, { ...current, version: `${current.version}-other` });
  };
  const directory = workDir();
  let executions = 0;
  try {
    await assert.rejects(
      runPersisted({
        store,
        key: KEY,
        workDir: directory,
        now: () => clock,
        deadline: 50_000,
        execute: async (path) => {
          executions += 1;
          insertCategory(path, `x-${executions}`);
        },
      }),
      (error: unknown) => error instanceof StateNotSavedError && error.retryable,
    );
    assert.equal(executions, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the lease makes a second writer wait for the first, and expires on its own", async () => {
  const store = new MemoryStore();
  let clock = 1_000;
  const options = { ttlMs: 10_000, maxWaitMs: 3_000, pollMs: 100, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
  const first = await acquireLease(store, "lease", "first", options);
  assert.ok(first);
  // Held and live: the second waits out maxWait, then goes ahead without it.
  assert.equal(await acquireLease(store, "lease", "second", options), null);
  await first.release();
  assert.ok(await acquireLease(store, "lease", "second", options), "released lease is free");
  // A holder that never releases (a timed-out function) is taken over after ttl.
  clock += 10_001;
  assert.ok(await acquireLease(store, "lease", "third", options));
});

test("the lease is never a single point of failure: a store error means going ahead without it", async () => {
  const store = await seededStore();
  store.failGet = (key) => (key.endsWith(".lease") ? new Error("lease store down") : undefined);
  const directory = workDir();
  try {
    assert.equal(await acquireLease(store, `${KEY}.lease`, "me"), null);
    const run = await runPersisted({
      store,
      key: KEY,
      workDir: directory,
      lease: true,
      execute: async (path) => insertCategory(path, "despite-lease-outage"),
    });
    assert.equal(run.outcome, "persisted");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("changesets survive the JSON round trip of a recorded outcome", async () => {
  const directory = workDir();
  try {
    const base = join(directory, "base.sqlite");
    const ours = join(directory, "ours.sqlite");
    await migrate(base);
    copyFileSync(base, ours);
    const db = new Database(ours);
    db.prepare(`INSERT INTO categories (id, name, slug) VALUES ('c', 'C', 'c')`).run();
    db.prepare(`INSERT INTO event_worker_state (id, cursor, updated_at) VALUES (1, NULL, ?)`).run(9_007_199_254_740_993n);
    db.close();
    const changeset = diffDatabases(base, ours);
    assert.deepEqual(changesetFromJson(changesetToJson(changeset)), changeset);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const FAKE_STELLAR_TOML = `
WEB_AUTH_ENDPOINT="https://anchor.example/auth"
SIGNING_KEY="GDKM7BQVFI7YFRKJZW7VP2QRTGGQBZIVIMSQ3EYKPXKN2ZFOZ6RA6OFY"

[[CURRENCIES]]
code="USDC"
issuer="GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
`;

/** A store holding one approved provider with two open future slots. */
async function storeWithTwoSlots(): Promise<{ store: MemoryStore; providerId: string; slots: [number, number] }> {
  const startsAt = Math.floor(Date.now() / 1000) + 7_200;
  let providerId = "";
  const store = await seededStore(async (path) => {
    const opened = openDatabase(path);
    try {
      providerId = await seedProviderProfile(opened, { isApproved: true, priceAmount: "10000000", depositRateBps: 2000 });
      await replaceFutureSlots(opened.db, providerId, [startsAt, startsAt + 3_600]);
    } finally {
      closeDatabase(opened);
    }
  });
  return { store, providerId, slots: [startsAt, startsAt + 3_600] };
}

function storedHolds(store: MemoryStore): string[] {
  return storedRows<{ client_wallet_address: string }>(
    store,
    `SELECT client_wallet_address FROM bookings ORDER BY client_wallet_address`,
  ).map((row) => row.client_wallet_address);
}

test("two concurrent holds both survive: the hold write path under overlapping requests", async () => {
  const { store, providerId, slots } = await storeWithTwoSlots();
  const bothRunning = barrier(2);
  const directories = [workDir(), workDir()];
  try {
    const clients = [
      { wallet: "GCLIENTWALLETONE", startsAt: slots[0] },
      { wallet: "GCLIENTWALLETTWO", startsAt: slots[1] },
    ];
    const runs = await Promise.all(
      clients.map((client, index) =>
        runPersisted({
          store,
          key: KEY,
          workDir: directories[index]!,
          setup: migrate,
          execute: async (path, attempt) => {
            const opened = openDatabase(path);
            try {
              // The same two steps `holdSlot` takes: find the slot, then the
              // atomic "insert only if the slot is free".
              const slot = await getSlotByProviderAndStart(opened.db, providerId, client.startsAt);
              assert.ok(slot);
              const now = Math.floor(Date.now() / 1000);
              const held = await insertBookingHoldIfSlotFree(
                opened.db,
                {
                  id: `hold-${client.wallet}-${attempt}`,
                  providerProfileId: providerId,
                  clientWalletAddress: client.wallet,
                  tokenAddress: "CUSDC",
                  depositAmount: "2000000",
                  cancelDeadline: client.startsAt - 86_400,
                  slotId: slot.id,
                  holdExpiresAt: now + 900,
                  createdAt: now,
                },
                now,
              );
              if (attempt === 1) await bothRunning();
              return held;
            } finally {
              closeDatabase(opened);
            }
          },
        }),
      ),
    );
    assert.deepEqual(runs.map((run) => run.result), [true, true]);
    assert.ok(runs.some((run) => run.attempts === 2), "one of the two must have been replayed");
    assert.deepEqual(storedHolds(store), ["GCLIENTWALLETONE", "GCLIENTWALLETTWO"]);
  } finally {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  }
});

/** The app module graph, or why it cannot load. Upstream \`main\` currently
 * has duplicate declarations in \`services/localDeposit.ts\` and
 * \`services/providerApplications.ts\` that stop \`app.ts\` from loading at
 * all (being repaired in Pactly-projects/Pactly#297); the route-level test
 * below runs as soon as it loads. */
async function loadApp() {
  try {
    const [{ createApp }, { issueMoneyAssertionToken }, { issuePactlyJwt }, usdc] = await Promise.all([
      import("../src/app.js"),
      import("../src/auth/assertion.js"),
      import("../src/auth/challenge.js"),
      import("../src/anchor/usdc.js"),
    ]);
    return { ok: true as const, createApp, issueMoneyAssertionToken, issuePactlyJwt, ...usdc };
  } catch (error) {
    return { ok: false as const, error: error as Error };
  }
}

function sessionIdFor(wallet: string): string {
  return `storage-test-session-${wallet}`;
}

test("two concurrent POST /bookings/hold requests through the app both keep their holds", async (t) => {
  const app = await loadApp();
  if (!app.ok) {
    t.skip(`app.ts does not load on this base: ${app.error.message.split("\\n")[0]}`);
    return;
  }
  const { createApp, issueMoneyAssertionToken, issuePactlyJwt, resetUsdcAssetCacheForTests, resolveUsdcAsset } = app;
  resetUsdcAssetCacheForTests();
  await resolveUsdcAsset({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => FAKE_STELLAR_TOML }) });
  const { store, providerId, slots } = await storeWithTwoSlots();
  const bothRunning = barrier(2);
  const directories = [workDir(), workDir()];
  try {
    const clients = [
      { wallet: "GCLIENTWALLETONE", startsAt: slots[0] },
      { wallet: "GCLIENTWALLETTWO", startsAt: slots[1] },
    ];
    const runs = await Promise.all(
      clients.map(async (client, index) => {
        const headers = {
          authorization: `Bearer ${await issuePactlyJwt(client.wallet, { sessionId: sessionIdFor(client.wallet) })}`,
          "x-pactly-assertion": await issueMoneyAssertionToken(client.wallet, { sessionId: sessionIdFor(client.wallet) }),
          "content-type": "application/json",
        };
        return runPersisted({
          store,
          key: KEY,
          workDir: directories[index]!,
          setup: migrate,
          lease: false,
          execute: async (path, attempt) => {
            const opened = openDatabase(path);
            try {
              // A session token is only accepted while its session row exists.
              opened.sqlite
                .prepare(`INSERT OR IGNORE INTO pactly_sessions (id, wallet_address, created_at, last_seen_at, device, renewal_hash)
                  VALUES (?, ?, ?, ?, 'test', ?)`)
                .run(sessionIdFor(client.wallet), client.wallet, Date.now(), Date.now(), `renewal-${client.wallet}`);
              const response = await createApp(opened.db).request("/bookings/hold", {
                method: "POST",
                headers,
                body: JSON.stringify({ providerId, slotStartsAt: client.startsAt }),
              });
              if (attempt === 1) await bothRunning();
              return response.status;
            } finally {
              closeDatabase(opened);
            }
          },
        });
      }),
    );
    assert.deepEqual(runs.map((run) => run.result), [201, 201]);
    assert.ok(runs.some((run) => run.attempts === 2), "one of the two must have been replayed");
    assert.deepEqual(storedHolds(store), ["GCLIENTWALLETONE", "GCLIENTWALLETTWO"]);
  } finally {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  }
});
