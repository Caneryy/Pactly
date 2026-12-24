import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

import { openTestDatabase, closeDatabase } from "./helpers.js";
import { idempotencyMiddleware, purgeExpiredIdempotencyResponses } from "../src/http/idempotency.js";
import { runRunnerTicksOnce } from "../src/runner.js";

function fixture() {
  const result = openTestDatabase();
  let now = 1_000;
  let calls = 0;
  const app = new Hono<{ Variables: { walletAddress: string } }>();
  app.use("*", async (c, next) => {
    c.set("walletAddress", c.req.header("x-test-wallet") ?? "wallet-a");
    await next();
  });
  app.post("/pay", idempotencyMiddleware(result.db, { now: () => now, retentionSeconds: 10 }), async (c) => {
    calls += 1;
    return c.json({ call: calls }, 201);
  });
  app.post("/other", idempotencyMiddleware(result.db, { now: () => now, retentionSeconds: 10 }), async (c) => {
    calls += 1;
    return c.json({ call: calls }, 200);
  });
  const request = (path = "/pay", body = "{}", key = "action-1", wallet = "wallet-a") => app.request(path, {
    method: "POST",
    headers: { "Idempotency-Key": key, "x-test-wallet": wallet, "content-type": "application/json" },
    body,
  });
  return { app, result, request, advance: (seconds: number) => { now += seconds; }, get calls() { return calls; } };
}

test("first call is stored and an exact repeat replays status and body", async () => {
  const f = fixture();
  try {
    const first = await f.request();
    const replay = await f.request();
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), await first.json());
    assert.equal(f.calls, 1);
  } finally { closeDatabase(f.result); }
});

test("same wallet and key with different body or route returns 422", async () => {
  const f = fixture();
  try {
    await f.request();
    for (const response of [await f.request("/pay", '{"amount":2}'), await f.request("/other")]) {
      assert.equal(response.status, 422);
      assert.equal((await response.json() as { code: string }).code, "IDEMPOTENCY_KEY_REUSED");
    }
    assert.equal(f.calls, 1);
  } finally { closeDatabase(f.result); }
});

test("an in-flight repeat returns 409 with Retry-After and cannot be reclaimed after retention", async () => {
  const result = openTestDatabase();
  let now = 1_000;
  let calls = 0;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const app = new Hono<{ Variables: { walletAddress: string } }>();
  app.use("*", async (c, next) => { c.set("walletAddress", "wallet-a"); await next(); });
  app.post("/pay", idempotencyMiddleware(result.db, { now: () => now, retentionSeconds: 10 }), async (c) => {
    calls += 1;
    entered();
    await gate;
    return c.json({ call: calls });
  });
  const send = () => app.request("/pay", { method: "POST", headers: { "Idempotency-Key": "action-1" } });
  try {
    const first = send();
    await started;
    now += 11;
    assert.equal(purgeExpiredIdempotencyResponses(result.db, now), 0);
    const repeat = await send();
    assert.equal(repeat.status, 409);
    assert.equal(repeat.headers.get("Retry-After"), "1");
    assert.equal((await repeat.json() as { code: string }).code, "IDEMPOTENCY_IN_PROGRESS");
    release();
    assert.equal((await first).status, 200);
    assert.equal((await send()).status, 200);
    assert.equal(calls, 1);
  } finally { release(); closeDatabase(result); }
});

test("the same key is isolated by authenticated wallet", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await (await f.request()).json(), { call: 1 });
    assert.deepEqual(await (await f.request("/pay", "{}", "action-1", "wallet-b")).json(), { call: 2 });
    assert.equal(f.calls, 2);
  } finally { closeDatabase(f.result); }
});

test("5xx and thrown handlers release the claim for a later retry", async () => {
  const result = openTestDatabase();
  const app = new Hono<{ Variables: { walletAddress: string } }>();
  let calls = 0;
  app.onError((_error, c) => c.json({ code: "internal_error", message: "try again" }, 500));
  app.use("*", async (c, next) => { c.set("walletAddress", "wallet-a"); await next(); });
  app.post("/pay", idempotencyMiddleware(result.db), (c) => {
    calls += 1;
    if (calls === 1) throw new Error("failed after write");
    if (calls === 2) return c.json({ code: "unavailable", message: "try again" }, 503);
    return c.json({ call: calls });
  });
  try {
    const send = () => app.request("/pay", { method: "POST", headers: { "Idempotency-Key": "action-1" } });
    assert.equal((await send()).status, 500);
    assert.equal((await send()).status, 503);
    assert.deepEqual(await (await send()).json(), { call: 3 });
    assert.deepEqual(await (await send()).json(), { call: 3 });
    assert.equal(calls, 3);
  } finally { closeDatabase(result); }
});

test("retryable refusals (401, 403, 408, 429) release the claim instead of being replayed", async () => {
  const result = openTestDatabase();
  const app = new Hono<{ Variables: { walletAddress: string } }>();
  let calls = 0;
  app.use("*", async (c, next) => { c.set("walletAddress", "wallet-a"); await next(); });
  app.post("/pay", idempotencyMiddleware(result.db), (c) => {
    calls += 1;
    if (calls === 1) return c.json({ code: "ASSERTION_STALE", message: "confirm again" }, 403);
    if (calls === 2) return c.json({ code: "RATE_LIMITED", message: "slow down" }, 429);
    return c.json({ call: calls }, 201);
  });
  try {
    const send = () => app.request("/pay", { method: "POST", headers: { "Idempotency-Key": "action-1" } });
    assert.equal((await send()).status, 403);
    assert.equal((await send()).status, 429);
    assert.deepEqual(await (await send()).json(), { call: 3 });
    assert.deepEqual(await (await send()).json(), { call: 3 });
    assert.equal(calls, 3);
  } finally { closeDatabase(result); }
});

test("completed responses expire and are purged, allowing key reuse", async () => {
  const f = fixture();
  try {
    await f.request();
    f.advance(11);
    assert.equal(purgeExpiredIdempotencyResponses(f.result.db, 1_011), 1);
    assert.deepEqual(await (await f.request()).json(), { call: 2 });
  } finally { closeDatabase(f.result); }
});

test("the one-shot runner purges completed expired responses", async () => {
  const f = fixture();
  try {
    await f.request();
    await runRunnerTicksOnce(f.result.db, { reconcilerConfigComplete: () => false });
    assert.deepEqual(await (await f.request()).json(), { call: 2 });
  } finally { closeDatabase(f.result); }
});

test("invalid keys are rejected and missing keys preserve ordinary behavior", async () => {
  const f = fixture();
  try {
    for (const key of ["bad key", "a".repeat(129)]) {
      assert.equal((await f.request("/pay", "{}", key)).status, 400);
    }
    const sendWithoutKey = () => f.app.request("/pay", { method: "POST" });
    assert.deepEqual(await (await sendWithoutKey()).json(), { call: 1 });
    assert.deepEqual(await (await sendWithoutKey()).json(), { call: 2 });
  } finally { closeDatabase(f.result); }
});
