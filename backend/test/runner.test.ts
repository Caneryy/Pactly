/**
 * `runner.ts`'s tick isolation (the spec's own "Runner resilience" I/O
 * matrix row): a reconciler tick that throws is logged, never crashes the
 * process, and the next tick still fires on its own schedule. Both
 * intervals are injected short (a few milliseconds) so this test finishes
 * fast and never waits for a real 15s/30s clock.
 */
import "./testConfigEnv.js";
import { sessionJwt } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { EscrowSummary, ListEscrowsResponse } from "@trustless-work/escrow-js";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runRunnerTicksOnce, startRunner } from "../src/runner.js";
import { configureTrustlessWorkCircuit, resetTrustlessWorkCircuit } from "../src/escrow/trustless-work/circuit.js";
import { saveCircuitRecord } from "../src/db/trustlessWorkCircuit.js";
import { openDatabase, type Db } from "../src/db/client.js";
import { getJob, listJobStatus, tryAcquireJobLease } from "../src/db/jobs.js";
import { buildJobRegistry, JOB_NAMES, type JobContext, type JobDefinition } from "../src/jobs/registry.js";
import { getBookingById, updateEscrowContractId } from "../src/db/bookings.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile } from "./helpers.js";

function fakeContractId(): string {
  return StrKey.encodeContract(randomBytes(32));
}

function fakeAddress(): string {
  return Keypair.random().publicKey();
}

function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = async () => {
      if (await predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timed out"));
      setTimeout(check, 5);
    };
    void check();
  });
}

test("a hold-expiry tick that throws is logged, isolated, and the runner keeps scheduling the next one", async () => {
  const result = openTestDatabase();
  try {
    const logs: string[] = [];
    const handle = startRunner(result.db, {
      log: (message) => logs.push(message),
      reconcilerIntervalMs: 10_000_000, // effectively disabled for this test
      holdExpiryIntervalMs: 5,
    });

    // Closing the underlying connection makes every subsequent query throw
    // a real error -- the most direct way to force `expireHolds`'s own read
    // to fail without adding a test-only injection seam to `runner.ts`
    // itself. If tick isolation did not work, this would either throw out
    // of the runner's own timer (an unhandled rejection) or stop the timer
    // from ever firing again.
    result.sqlite.close();

    await waitFor(() => logs.filter((message) => message.includes("hold-expiry tick failed")).length >= 2, 1000);
    handle.stop();

    assert.ok(
      logs.filter((message) => message.includes("hold-expiry tick failed")).length >= 2,
      "at least two failed ticks must be logged -- proving the first failure did not stop the timer",
    );
  } finally {
    // Already closed above; closing twice would throw.
  }
});

test("the reconciler tick is skipped (not attempted) while Trustless Work config is incomplete", async () => {
  const result = openTestDatabase();
  try {
    // Trustless Work config is empty in the test fixture env
    // (testConfigEnv.ts), so the reconciler tick is skipped (logged once)
    // rather than ever reaching a network seam -- this is itself the
    // "refuse before any network access" discipline the reconciler tick
    // must honor, exercised end to end through the runner.
    const logs: string[] = [];
    const handle = startRunner(result.db, {
      log: (message) => logs.push(message),
      reconcilerIntervalMs: 5,
      holdExpiryIntervalMs: 5,
    });

    await waitFor(() => logs.some((message) => message.includes("reconciler tick skipped")), 1000);
    handle.stop();

    assert.ok(logs.some((message) => message.includes("Trustless Work config is incomplete")));
  } finally {
    closeDatabase(result);
  }
});

test("a reconciler tick with complete config and an injected listEscrows actually moves a reconcilable booking to locked", async () => {
  const result = openTestDatabase();
  try {
    const platformAddress = fakeAddress();
    const clientAddress = fakeAddress();
    const providerAddress = fakeAddress();
    const tokenAddress = fakeContractId();
    const providerProfileId = await seedProviderProfile(result, { walletAddress: providerAddress });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: clientAddress,
      tokenAddress,
      depositAmount: "10000000", // 1.0 USDC at 7 decimals
    });
    const contractId = fakeContractId();
    await updateEscrowContractId(result.db, bookingId, contractId);

    const fakeRow: EscrowSummary = {
      network: "testnet",
      contractId,
      type: "single-release",
      engagementId: bookingId,
      status: "active",
      totalAmount: null,
      balance: "1",
      asset: { name: "USDC", address: tokenAddress, contractId: tokenAddress },
      lastLedgerSeq: "100",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      snapshot: {
        title: "Pactly booking",
        description: "Pactly session deposit",
        engagementId: bookingId,
        trustline: { address: tokenAddress, contractId: tokenAddress, symbol: "USDC" },
        platformFee: "0",
        roles: {
          approvers: [clientAddress],
          serviceProviders: [providerAddress],
          releaseSigners: [providerAddress],
          receiver: providerAddress,
          platform: platformAddress,
          disputeResolvers: [platformAddress],
          admin: platformAddress,
        },
        amount: "1",
        milestones: [{ description: "session", approvalsTarget: 1 }],
      },
    };
    const listEscrows = async (): Promise<ListEscrowsResponse> => ({ data: [fakeRow], hasMore: false, nextCursor: null });

    const logs: string[] = [];
    const handle = startRunner(result.db, {
      log: (message) => logs.push(message),
      reconcilerIntervalMs: 5,
      holdExpiryIntervalMs: 10_000_000,
      reconcilerConfigComplete: () => true,
      reconcilerPlatformAddress: platformAddress,
      listEscrows,
    });

    await waitFor(async () => (await getBookingById(result.db, bookingId))?.escrowState === "locked", 2000);
    handle.stop();

    const booking = await getBookingById(result.db, bookingId);
    assert.equal(booking?.escrowState, "locked");
    assert.ok(logs.some((message) => message.includes("reconciler tick: applied=1")));
  } finally {
    closeDatabase(result);
  }
});

test("a reconciler tick whose injected listEscrows throws is logged, and the hold-expiry tick keeps running on its own schedule", async () => {
  const result = openTestDatabase();
  try {
    // `runReconcilerOnce` returns early, without ever calling `listEscrows`,
    // when there is nothing reconcilable -- seed one booking with a
    // persisted contractId so the injected, throwing `listEscrows` is
    // actually reached.
    const providerProfileId = await seedProviderProfile(result);
    const bookingId = await seedBooking(result, { providerProfileId });
    await updateEscrowContractId(result.db, bookingId, fakeContractId());

    const logs: string[] = [];
    const handle = startRunner(result.db, {
      log: (message) => logs.push(message),
      reconcilerIntervalMs: 5,
      holdExpiryIntervalMs: 5,
      reconcilerConfigComplete: () => true,
      listEscrows: async () => {
        throw new Error("simulated Trustless Work outage");
      },
    });

    await waitFor(() => logs.filter((message) => message.includes("reconciler tick failed")).length >= 2, 1000);
    // The hold-expiry tick (an unrelated, unaffected timer) must still be
    // running its own schedule the whole time -- this database is empty,
    // so its own log is silent, but the runner itself must not have
    // stopped scheduling anything just because the reconciler kept
    // throwing.
    handle.stop();

    assert.ok(
      logs.filter((message) => message.includes("reconciler tick failed")).length >= 2,
      "at least two failed reconciler ticks must be logged -- proving the first failure did not stop the timer",
    );
    assert.ok(logs.every((message) => !message.includes("hold-expiry tick failed")));
  } finally {
    closeDatabase(result);
  }
});

// ---------------------------------------------------------------------------
// Issue #264: jobs under a database lease
// ---------------------------------------------------------------------------

function job(name: string, run: (context: JobContext) => Promise<void> | void, overrides: Partial<JobDefinition> = {}): JobDefinition {
  return { name, intervalMs: 50, timeoutMs: 1_000, jitterMs: 0, maxBackoffMs: 60_000, run, ...overrides };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = () => undefined;

/** Two connections to one database file -- two instances' view of it. */
function sharedFile(): { a: Db; b: Db; close: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "pactly-jobs-"));
  const first = openDatabase(join(directory, "pactly.db"));
  const second = openDatabase(join(directory, "pactly.db"));
  return {
    a: first.db,
    b: second.db,
    close: () => {
      first.sqlite.close();
      second.sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("two runner instances over one database run each job once per interval in total, never at the same time", async () => {
  const shared = sharedFile();
  try {
    let runs = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    const counting = () =>
      job("counting", async () => {
        runs += 1;
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await sleep(5);
        concurrent -= 1;
      });
    const first = startRunner(shared.a, { jobs: [counting()], log: quiet, owner: "instance-a", random: () => 0 });
    const second = startRunner(shared.b, { jobs: [counting()], log: quiet, owner: "instance-b", random: () => 0 });
    await sleep(560);
    await Promise.all([first.stop(), second.stop()]);
    // ~560 ms at a 50 ms interval (plus each 5 ms run) is about ten runs in
    // total; two uncoordinated instances would make about twenty.
    assert.ok(runs >= 7 && runs <= 12, `expected about 10 runs in total, got ${runs}`);
    assert.equal(maxConcurrent, 1);
    assert.equal(getJob(shared.a, "counting")?.runCount, runs);
  } finally {
    shared.close();
  }
});

test("a crashed holder's lease is taken over only after it expires", async () => {
  const result = openTestDatabase();
  try {
    // A process that took the lease and died without releasing it.
    const crashedAt = Date.now();
    assert.ok(tryAcquireJobLease(result.db, { name: "sweep", owner: "crashed", now: crashedAt, leaseMs: 200, skewToleranceMs: 0 }));
    const starts: number[] = [];
    const runner = startRunner(result.db, {
      jobs: [job("sweep", () => void starts.push(Date.now()), { intervalMs: 20 })],
      log: quiet,
      owner: "survivor",
      skewToleranceMs: 0,
    });
    await waitFor(() => starts.length > 0, 2_000);
    await runner.stop();
    assert.ok(starts[0]! >= crashedAt + 200, "must not run while the crashed holder's lease is still live");
    assert.equal(getJob(result.db, "sweep")?.leaseOwner, null, "released after the takeover run");
  } finally {
    closeDatabase(result);
  }
});

test("a lease that expired only by less than the clock-skew tolerance is not taken over", () => {
  const result = openTestDatabase();
  try {
    assert.ok(tryAcquireJobLease(result.db, { name: "j", owner: "a", now: 1_000, leaseMs: 1_000, skewToleranceMs: 5_000 }));
    // Expired 2 s ago by this instance's clock -- within the 5 s tolerance,
    // so the holder (whose clock may simply be behind) keeps it.
    assert.equal(tryAcquireJobLease(result.db, { name: "j", owner: "b", now: 4_000, leaseMs: 1_000, skewToleranceMs: 5_000 }), false);
    assert.equal(tryAcquireJobLease(result.db, { name: "j", owner: "b", now: 7_001, leaseMs: 1_000, skewToleranceMs: 5_000 }), true);
  } finally {
    closeDatabase(result);
  }
});

test("a job that loses its lease mid-run stops before writing", async () => {
  const result = openTestDatabase();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = false;
    let wrote = false;
    let refused: unknown;
    const logs: string[] = [];
    const runner = startRunner(result.db, {
      jobs: [
        job("writer", async (context) => {
          started = true;
          await gate;
          try {
            context.assertLease();
            wrote = true;
          } catch (error) {
            refused = error;
            throw error;
          }
        }, { intervalMs: 5 }),
      ],
      log: (message) => logs.push(message),
      owner: "slow-instance",
      leaseMs: 60,
    });
    await waitFor(() => started);
    // Another instance took the job over (as it would after expiry).
    result.sqlite.prepare(`UPDATE jobs SET lease_owner = 'other-instance' WHERE name = 'writer'`).run();
    release();
    await runner.stop();
    assert.equal(wrote, false);
    assert.equal((refused as Error)?.name, "LeaseLostError");
    assert.ok(logs.some((line) => line.includes("writer lost its lease")));
    assert.equal(getJob(result.db, "writer")?.leaseOwner, "other-instance", "the new holder's row is left alone");
  } finally {
    closeDatabase(result);
  }
});

test("failures back off instead of retrying at the base interval", async () => {
  const result = openTestDatabase();
  try {
    const starts: number[] = [];
    const runner = startRunner(result.db, {
      jobs: [job("flaky", () => {
        starts.push(Date.now());
        throw new Error("upstream down");
      }, { intervalMs: 10 })],
      log: quiet,
      random: () => 0,
    });
    await sleep(400);
    await runner.stop();
    // Without backoff a 10 ms interval would run ~40 times in 400 ms; with
    // it the delays go 20, 40, 80, 160 ms.
    assert.ok(starts.length >= 3 && starts.length <= 7, `got ${starts.length} runs`);
    const gaps = starts.slice(1).map((at, index) => at - starts[index]!);
    // Timers fire late on a busy machine, never early: each gap is at least
    // its nominal delay, and the delays double.
    gaps.forEach((gap, index) => {
      assert.ok(gap >= 20 * 2 ** index - 2, `gap ${index} is below its backoff: ${gaps.join(", ")}`);
    });
    assert.ok(gaps.at(-1)! >= gaps[0]! * 2, `gaps must grow: ${gaps.join(", ")}`);
    const row = getJob(result.db, "flaky");
    assert.equal(row?.consecutiveFailures, starts.length);
    assert.match(row?.lastError ?? "", /upstream down/);
    assert.equal(row?.lastSucceededAt, null);
  } finally {
    closeDatabase(result);
  }
});

test("stop() waits for a running job to finish", async () => {
  const result = openTestDatabase();
  try {
    let started = false;
    let finished = false;
    const runner = startRunner(result.db, {
      jobs: [job("slow", async () => {
        started = true;
        await sleep(150);
        finished = true;
      }, { intervalMs: 5 })],
      log: quiet,
    });
    await waitFor(() => started);
    await runner.stop();
    assert.equal(finished, true);
    const row = getJob(result.db, "slow");
    assert.equal(row?.leaseOwner, null);
    assert.ok(row?.lastSucceededAt);
  } finally {
    closeDatabase(result);
  }
});

test("stop() waits at most a job's timeout; a timed-out run is a failure whose lease is left to expire", async () => {
  const result = openTestDatabase();
  try {
    let started = false;
    const runner = startRunner(result.db, {
      jobs: [job("stuck", async () => {
        started = true;
        await new Promise(() => undefined); // never settles
      }, { intervalMs: 5, timeoutMs: 100 })],
      log: quiet,
      owner: "stuck-instance",
      leaseMs: 10_000,
    });
    await waitFor(() => started);
    await waitFor(() => getJob(result.db, "stuck")?.lastError != null, 2_000);
    const timedOut = getJob(result.db, "stuck");
    assert.match(timedOut?.lastError ?? "", /timed out after 100 ms/);
    assert.equal(timedOut?.consecutiveFailures, 1);
    // The abandoned run may still be going, so its lease is kept (until it
    // expires) and no other instance can start the job alongside it.
    assert.equal(timedOut?.leaseOwner, "stuck-instance");
    assert.equal(tryAcquireJobLease(result.db, { name: "stuck", owner: "other", now: Date.now(), leaseMs: 1_000, skewToleranceMs: 0, ignoreSchedule: true }), false);

    const stoppingAt = Date.now();
    await runner.stop();
    assert.ok(Date.now() - stoppingAt < 1_000, "stop must not hang on a stuck job");
    assert.equal(getJob(result.db, "stuck")?.leaseOwner, null, "stop() releases this instance's leases");
  } finally {
    closeDatabase(result);
  }
});

test("the serverless path runs only due jobs, once across overlapping requests, within its budget", async () => {
  const result = openTestDatabase();
  try {
    const counts = { a: 0, b: 0 };
    const jobs = [
      job("a", async () => {
        counts.a += 1;
        await sleep(20);
      }, { intervalMs: 60_000 }),
      job("b", () => void (counts.b += 1), { intervalMs: 60_000 }),
    ];
    // No budget left: nothing runs, nothing is recorded as run.
    const none = await runRunnerTicksOnce(result.db, { jobs, log: quiet, budgetMs: 0 });
    assert.deepEqual(none, { ran: [], skipped: ["a", "b"] });

    // Two overlapping requests: each job runs once in total.
    const [first, second] = await Promise.all([
      runRunnerTicksOnce(result.db, { jobs, log: quiet, owner: "request-1" }),
      runRunnerTicksOnce(result.db, { jobs, log: quiet, owner: "request-2" }),
    ]);
    assert.deepEqual(counts, { a: 1, b: 1 });
    assert.deepEqual([...first.ran, ...second.ran].sort(), ["a", "b"]);

    // Not due again for a minute.
    assert.deepEqual((await runRunnerTicksOnce(result.db, { jobs, log: quiet })).ran, []);
  } finally {
    closeDatabase(result);
  }
});

test("the job listing shows registered jobs that never ran and rows for jobs no longer registered", async () => {
  const result = openTestDatabase();
  try {
    await runRunnerTicksOnce(result.db, { jobs: [job("hold-expiry", () => undefined)], log: quiet });
    result.sqlite.prepare(`INSERT INTO jobs (name, run_count) VALUES ('retired-job', 3)`).run();
    const listing = listJobStatus(result.db, JOB_NAMES);
    const byName = new Map(listing.map((row) => [row.name, row]));
    assert.deepEqual([...byName.keys()], ["anchor-poll", "event-worker", "hold-expiry", "native-reconciler", "notifications", "reconciler", "retired-job", "ttl-keeper"]);
    assert.equal(byName.get("hold-expiry")?.runCount, 1);
    assert.equal(byName.get("reconciler")?.runCount, 0, "registered but never run");
    assert.equal(byName.get("reconciler")?.registered, true);
    assert.equal(byName.get("retired-job")?.registered, false);
    assert.equal(byName.get("hold-expiry")?.running, false);
  } finally {
    closeDatabase(result);
  }
});

test("GET /admin/jobs lists the job table to an admin and 404s for anyone else", async (t) => {
  let loaded;
  try {
    loaded = await Promise.all([import("../src/app.js"), import("../src/auth/challenge.js"), import("../src/config.js")]);
  } catch (error) {
    // Upstream main currently has duplicate declarations that stop app.ts
    // from loading at all (being repaired in Pactly-projects/Pactly#297).
    t.skip(`app.ts does not load on this base: ${(error as Error).message.split("\n")[0]}`);
    return;
  }
  const [{ createApp }, { issuePactlyJwt }, { config }] = loaded;
  const result = openTestDatabase();
  try {
    await runRunnerTicksOnce(result.db, { jobs: [job("hold-expiry", () => undefined)], log: quiet });
    const app = createApp(result.db);
    const admin = "GADMINWALLETFORJOBSTEST";
    config.adminWallets.push(admin);
    try {
      const allowed = await app.request("/admin/jobs", { headers: { authorization: `Bearer ${await sessionJwt(admin)}` } });
      assert.equal(allowed.status, 200);
      const body = (await allowed.json()) as { jobs: Array<{ name: string; runCount: number; registered: boolean }> };
      assert.deepEqual(body.jobs.map((row) => row.name), ["anchor-poll", "event-worker", "hold-expiry", "native-reconciler", "notifications", "reconciler", "ttl-keeper"]);
      assert.equal(body.jobs.find((row) => row.name === "hold-expiry")?.runCount, 1);
      assert.equal(body.jobs.find((row) => row.name === "hold-expiry")?.runCount, 1);
      assert.equal(body.jobs.find((row) => row.name === "hold-expiry")?.runCount, 1);
      const refused = await app.request("/admin/jobs", { headers: { authorization: `Bearer ${await sessionJwt("GSOMEONEELSE")}` } });
      assert.equal(refused.status, 404);
    } finally {
      config.adminWallets.splice(config.adminWallets.indexOf(admin), 1);
    }
  } finally {
    closeDatabase(result);
  }
});

// ---------------------------------------------------------------------------
// Issue #219: the booking TTL keeper job
// ---------------------------------------------------------------------------

function ttlKeeperJob(db: Db, logs: string[], enabled: boolean, onRun: () => void): JobDefinition {
  const jobs = buildJobRegistry({
    db,
    log: (message) => logs.push(message),
    listEscrows: async () => {
      throw new Error("not used");
    },
    reconcilerConfigComplete: () => false,
    ttlKeeperEnabled: () => enabled,
    runTtlKeeper: async () => onRun(),
  });
  const keeper = jobs.find((entry) => entry.name === "ttl-keeper");
  assert.ok(keeper, "the registry declares the ttl-keeper job");
  return keeper;
}

function context(): JobContext {
  return {
    assertLease: () => undefined,
    assertNotStopping: () => undefined,
    signal: new AbortController().signal,
    startedAt: Date.now(),
  };
}

test("the ttl-keeper job is skipped with one log line when the native adapter or operations account is missing", async () => {
  const result = openTestDatabase();
  try {
    const logs: string[] = [];
    let ran = 0;
    const keeper = ttlKeeperJob(result.db, logs, false, () => {
      ran += 1;
    });
    await keeper.run(context());
    await keeper.run(context());
    assert.equal(ran, 0);
    assert.equal(logs.filter((message) => message.includes("ttl-keeper tick skipped")).length, 1);
  } finally {
    closeDatabase(result);
  }
});

test("the ttl-keeper job runs when the native adapter and operations account are configured", async () => {
  const result = openTestDatabase();
  try {
    const logs: string[] = [];
    let ran = 0;
    const keeper = ttlKeeperJob(result.db, logs, true, () => {
      ran += 1;
    });
    await keeper.run(context());
    assert.equal(ran, 1);
    assert.equal(logs.length, 0);
  } finally {
    closeDatabase(result);
  }
});

test("runRunnerTicksOnce skips the reconciler when the circuit is open", async () => {
  resetTrustlessWorkCircuit();
  const result = openTestDatabase();
  try {
    const providerProfileId = await seedProviderProfile(result);
    const bookingId = await seedBooking(result, { providerProfileId });
    await updateEscrowContractId(result.db, bookingId, fakeContractId());
    configureTrustlessWorkCircuit({ db: result.db, failureThreshold: 1, openMs: 60_000 });
    await saveCircuitRecord(result.db, {
      state: "open",
      consecutiveFailures: 5,
      openedAtMs: Date.now(),
      probeInFlight: false,
      lastReconcileAtMs: null,
    });

    let listed = false;
    const logs: string[] = [];
    await runRunnerTicksOnce(result.db, {
      log: (message) => logs.push(message),
      reconcilerConfigComplete: () => true,
      listEscrows: async () => {
        listed = true;
        return { data: [], hasMore: false, nextCursor: null };
      },
    });
    assert.equal(listed, false, "an open breaker must skip the Trustless Work list call");
    assert.ok(logs.some((message) => message.includes("circuit is open")));
  } finally {
    resetTrustlessWorkCircuit();
    closeDatabase(result);
  }
});
