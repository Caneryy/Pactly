import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";
import { createLogger, redactString } from "../src/observability/logger.js";
import { MetricsRegistry } from "../src/observability/metrics.js";

test("log lines are valid JSON with the request id, and redaction removes tokens and XDR", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await app.request("/categories", { headers: { "X-Request-Id": "req-abc" } });
    assert.equal(response.headers.get("X-Request-Id"), "req-abc");

    const lines: string[] = [];
    const log = createLogger({ level: "debug", format: "json", write: (line) => lines.push(line) });
    log.info("request served", { requestId: "req-abc", bookingId: "b1" });
    const parsed = JSON.parse(lines[0]!) as { level: string; time: string; message: string; requestId: string; bookingId: string };
    assert.equal(parsed.level, "info");
    assert.equal(typeof parsed.time, "string");
    assert.equal(parsed.message, "request served");
    assert.equal(parsed.requestId, "req-abc");
    assert.equal(parsed.bookingId, "b1");

    const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature";
    const xdr = "AAAAAgAAAAB".repeat(10);
    const redacted = redactString(`${token} ${xdr} someone@example.com`);
    assert.ok(!redacted.includes(token));
    assert.ok(!redacted.includes(xdr));
    assert.ok(!redacted.includes("someone@example.com"));
    assert.ok(redacted.includes("[REDACTED_EMAIL]"));

    // Very long request id text is replaced with a generated id.
    const longId = "x".repeat(200);
    const bad = await app.request("/categories", { headers: { "X-Request-Id": longId } });
    assert.notEqual(bad.headers.get("X-Request-Id"), longId);
    assert.ok((bad.headers.get("X-Request-Id") ?? "").length <= 64);
  } finally {
    closeDatabase(result);
  }
});

test("readiness reports a failing dependency without failing liveness, and metrics output has pattern labels", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db, {
      metricsToken: "secret-metrics-token",
      readiness: {
        timeoutMs: 50,
        fetchImpl: (async (url: string | URL) => {
          if (String(url).includes("stellar.toml")) return new Response("ok", { status: 200 });
          throw new Error("rpc down");
        }) as unknown as typeof fetch,
      },
    });
    const health = await app.request("/health");
    assert.equal(health.status, 200);

    const ready = await app.request("/ready");
    assert.equal(ready.status, 503);
    const readyBody = (await ready.json()) as { status: string; checks: Record<string, { ok: boolean }> };
    assert.equal(readyBody.status, "not_ready");
    assert.equal(readyBody.checks.database?.ok, true);
    assert.equal(readyBody.checks.rpc?.ok, false);
    assert.equal(readyBody.checks.anchor?.ok, true);

    await app.request("/categories");
    await app.request("/bookings/abc123");
    const denied = await app.request("/metrics");
    assert.equal(denied.status, 404);
    const metrics = await app.request("/metrics", { headers: { authorization: "Bearer secret-metrics-token" } });
    assert.equal(metrics.status, 200);
    const text = await metrics.text();
    assert.ok(text.includes("pactly_http_requests_total"));
    assert.ok(text.includes('route="/bookings/:id"'));
    assert.ok(!text.includes('route="/bookings/abc123"'));
    assert.ok(text.includes('route="/categories"'));
    for (const line of text.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      assert.match(line, /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? [0-9.eE+-]+$/);
    }

    const registry = new MetricsRegistry();
    registry.incCounter("pactly_reconciler_results_total", { result: "applied" });
    assert.ok(registry.render().includes('pactly_reconciler_results_total{result="applied"} 1'));

    const routeResponse = await app.request("/health");
    assert.equal(routeResponse.headers.get("X-Request-Id") !== null, true);
  } finally {
    closeDatabase(result);
  }
});
