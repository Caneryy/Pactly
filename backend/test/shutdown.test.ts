/**
 * Issue #331: the ordered shutdown -- the sequence itself with fakes, then
 * against a real runner, a real HTTP listener and the real process.
 */
import "./testConfigEnv.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";
import { getJob } from "../src/db/jobs.js";
import type { JobContext, JobDefinition } from "../src/jobs/registry.js";
import { runRunnerTicksOnce, startRunner } from "../src/runner.js";
import { createShutdown } from "../src/shutdown.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

function job(run: (context: JobContext) => Promise<void> | void): JobDefinition {
  return { name: "slow", intervalMs: 1, timeoutMs: 60_000, jitterMs: 0, maxBackoffMs: 1, run };
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  // The runner's own timers are unref'd, so something has to keep the event
  // loop alive while a test waits for a tick.
  const alive = setInterval(() => {}, 1_000);
  const opened = new Promise<void>((resolve) => (open = resolve)).finally(() => clearInterval(alive));
  return { opened, open };
}

test("the stages run in order, and a second call does not repeat them", async () => {
  const stages: string[] = [];
  const shutdown = createShutdown({
    refuseRequests: () => stages.push("refuse"),
    runner: { stop: async () => void stages.push("runner") },
    closeDatabase: () => stages.push("database"),
    log: () => {},
  });
  const server = {
    close(callback: () => void) {
      stages.push("server");
      callback();
    },
  };
  const [first, second] = await Promise.all([shutdown({ server }), shutdown({ server })]);
  assert.deepEqual(stages, ["refuse", "runner", "server", "database"]);
  assert.deepEqual(first, { timedOut: false });
  assert.equal(second, first);
});

test("stopping while a tick is mid-flight waits for it before closing the database", async () => {
  const database = openTestDatabase();
  const started = gate();
  const finish = gate();
  let wrote = false;
  const runner = startRunner(database.db, {
    log: () => {},
    jobs: [
      job(async (context) => {
        started.open();
        await finish.opened;
        context.assertLease();
        wrote = true;
      }),
    ],
  });
  await started.opened;

  let closed = false;
  const shutdown = createShutdown({
    runner,
    refuseRequests: () => {},
    closeDatabase: () => {
      assert.equal(wrote, true, "the tick must finish before the database closes");
      assert.equal(getJob(database.db, "slow")?.leaseOwner, null);
      closeDatabase(database);
      closed = true;
    },
    log: () => {},
  });
  const stopping = shutdown();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false);
  finish.open();
  assert.deepEqual(await stopping, { timedOut: false });
  assert.equal(closed, true);
});

test("a tick that never finishes hits the deadline, and the database is still closed", async () => {
  const database = openTestDatabase();
  const started = gate();
  const runner = startRunner(database.db, {
    log: () => {},
    jobs: [
      job(() => {
        started.open();
        return new Promise<void>(() => {});
      }),
    ],
  });
  await started.opened;
  let closes = 0;
  const shutdown = createShutdown({
    runner,
    refuseRequests: () => {},
    closeDatabase: () => {
      closes += 1;
      closeDatabase(database);
    },
    log: () => {},
  });
  assert.deepEqual(await shutdown({ timeoutMs: 30 }), { timedOut: true });
  assert.equal(closes, 1);
});

test("a job stops at its next batch once the runner is stopping, without counting as a failure", async () => {
  const database = openTestDatabase();
  try {
    const started = gate();
    const nextBatch = gate();
    let batches = 0;
    const runner = startRunner(database.db, {
      log: () => {},
      jobs: [
        job(async (context) => {
          for (;;) {
            context.assertNotStopping();
            batches += 1;
            started.open();
            await nextBatch.opened;
          }
        }),
      ],
    });
    await started.opened;
    const stopped = runner.stop();
    nextBatch.open();
    await stopped;
    assert.equal(batches, 1);
    const row = getJob(database.db, "slow");
    assert.equal(row?.leaseOwner, null);
    assert.equal(row?.consecutiveFailures, 0);
  } finally {
    closeDatabase(database);
  }
});

test("the serverless path never reports that it is stopping", async () => {
  const database = openTestDatabase();
  try {
    const result = await runRunnerTicksOnce(database.db, { log: () => {}, jobs: [job((context) => context.assertNotStopping())] });
    assert.deepEqual(result.ran, ["slow"]);
    assert.equal(getJob(database.db, "slow")?.consecutiveFailures, 0);
  } finally {
    closeDatabase(database);
  }
});

test("while shutting down, /health says so and every route answers 503 with Retry-After", async () => {
  const database = openTestDatabase();
  try {
    let shuttingDown = false;
    const app = createApp(database.db, { isShuttingDown: () => shuttingDown });
    assert.equal((await app.request("/health")).status, 200);

    shuttingDown = true;
    const health = await app.request("/health");
    assert.equal(health.status, 503);
    assert.equal(health.headers.get("Retry-After"), "10");
    assert.deepEqual(await health.json(), { status: "shutting_down" });
    const route = await app.request("/categories");
    assert.equal(route.status, 503);
    assert.equal(route.headers.get("Retry-After"), "10");
    assert.equal(((await route.json()) as { code: string }).code, "SHUTTING_DOWN");
  } finally {
    closeDatabase(database);
  }
});

test("a request in flight is answered before the database closes, and one that hangs is cut off", async () => {
  for (const hangs of [false, true]) {
    const arrived = gate();
    const answer = gate();
    let answered = false;
    const server = createServer((_request, response) => {
      arrived.open();
      void answer.opened.then(() => {
        answered = true;
        response.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const request = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`).then(
      (response) => response.text(),
      () => "cut off",
    );
    await arrived.opened;

    const shutdown = createShutdown({
      runner: { stop: async () => {} },
      refuseRequests: () => {},
      closeDatabase: () => assert.equal(answered, !hangs),
      log: () => {},
    });
    const stopping = shutdown({ server, timeoutMs: hangs ? 50 : 5_000 });
    setTimeout(answer.open, hangs ? 200 : 20);
    assert.deepEqual(await stopping, { timedOut: hangs });
    assert.equal(await request, hangs ? "cut off" : "ok");
  }
});

test("SIGTERM stops the real process with one line per stage and exit code 0", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pactly-shutdown-"));
  const port = await new Promise<number>((resolve) => {
    const probe = createTcpServer().listen(0, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  // PACTLY_ENV_FILE (testConfigEnv.ts) supplies every other variable.
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
    env: { ...process.env, BACKEND_PORT: String(port), DATABASE_PATH: join(directory, "pactly.db") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const kill = setTimeout(() => child.kill("SIGKILL"), 20_000);
  let output = "";
  try {
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.stdout.on("data", (chunk) => {
      const before = output.includes("listening");
      output += chunk;
      if (!before && output.includes("listening")) child.kill("SIGTERM");
    });
    assert.equal(await exited, 0, output);
    assert.deepEqual(output.split("\n").filter((line) => line.startsWith("[shutdown]")), [
      "[shutdown] SIGTERM received",
      "[shutdown] refusing new requests",
      "[shutdown] background jobs stopped",
      "[shutdown] HTTP listener closed",
      "[shutdown] database closed",
    ]);
  } finally {
    clearTimeout(kill);
    child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
});
