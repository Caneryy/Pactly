import "./testConfigEnv.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { OutboundHttpError, outboundFetch } from "../src/http/outbound.js";

let server: Server;
let baseUrl: string;

function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = req.url ?? "/";
  if (url === "/ok") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url === "/slow") {
    // Deliberately never answer inside the tiny test timeout.
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    }, 500);
    return;
  }
  if (url === "/stream") {
    // Chunked, no Content-Length: the cap must be enforced while reading.
    res.writeHead(200, { "content-type": "text/plain" });
    const chunk = "x".repeat(64);
    let sent = 0;
    const timer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(timer);
        return;
      }
      sent += 1;
      res.write(chunk);
      if (sent >= 64) {
        clearInterval(timer);
        res.end();
      }
    }, 1);
    res.on("close", () => clearInterval(timer));
    return;
  }
  if (url === "/redirect-private") {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
    res.end();
    return;
  }
  if (url === "/redirect-loop") {
    res.writeHead(302, { location: "/redirect-loop" });
    res.end();
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

before(async () => {
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

test("refuses plain http targets unless the development setting is on", async () => {
  await assert.rejects(
    () =>
      outboundFetch(`${baseUrl}/ok`, undefined, {
        allowInsecureHttp: false,
        allowPrivateHosts: false,
        timeoutMs: 1_000,
      }),
    (error: unknown) =>
      error instanceof OutboundHttpError &&
      error.reason === "insecure_scheme" &&
      error.host === new URL(baseUrl).host,
  );
});

test("returns the response body for an allowed target", async () => {
  const response = await outboundFetch(`${baseUrl}/ok`, undefined, {
    allowInsecureHttp: true,
    allowPrivateHosts: false,
    timeoutMs: 1_000,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test("times out slow responses and records the target host and reason without leaking the body or headers", async () => {
  await assert.rejects(
    () =>
      outboundFetch(
        `${baseUrl}/slow`,
        {
          method: "POST",
          headers: { authorization: "Bearer header-secret", "x-api-key": "key-secret" },
          body: JSON.stringify({ secret: "body-secret" }),
        },
        { allowInsecureHttp: true, allowPrivateHosts: false, timeoutMs: 50 },
      ),
    (error: unknown) => {
      assert.ok(error instanceof OutboundHttpError);
      assert.equal(error.reason, "timeout");
      assert.equal(error.host, new URL(baseUrl).host);
      const serialized = `${error.message} ${error.name} ${error.host} ${error.reason}`;
      assert.ok(!serialized.includes("header-secret"));
      assert.ok(!serialized.includes("key-secret"));
      assert.ok(!serialized.includes("body-secret"));
      return true;
    },
  );
});

test("enforces the response size cap while streaming a body with no Content-Length", async () => {
  await assert.rejects(
    () =>
      outboundFetch(`${baseUrl}/stream`, undefined, {
        allowInsecureHttp: true,
        allowPrivateHosts: false,
        maxResponseBytes: 64,
        timeoutMs: 2_000,
      }),
    (error: unknown) =>
      error instanceof OutboundHttpError &&
      error.reason === "response_too_large" &&
      error.host === new URL(baseUrl).host,
  );
});

test("refuses a redirect from an allowed host to a private-range target", async () => {
  await assert.rejects(
    () =>
      outboundFetch(`${baseUrl}/redirect-private`, undefined, {
        allowInsecureHttp: true,
        allowPrivateHosts: false,
        timeoutMs: 1_000,
      }),
    (error: unknown) =>
      error instanceof OutboundHttpError &&
      error.reason === "blocked_host" &&
      error.host === "169.254.169.254",
  );
});

test("stops after the redirect limit", async () => {
  await assert.rejects(
    () =>
      outboundFetch(`${baseUrl}/redirect-loop`, undefined, {
        allowInsecureHttp: true,
        allowPrivateHosts: false,
        maxRedirects: 3,
        timeoutMs: 1_000,
      }),
    (error: unknown) =>
      error instanceof OutboundHttpError && error.reason === "too_many_redirects",
  );
});
