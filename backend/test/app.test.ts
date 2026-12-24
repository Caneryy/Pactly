/**
 * The HTTP layer (`app.ts`): `/auth/challenge`, `/auth/verify`, and
 * `requirePactlyAuth`, driven through Hono's own `app.request(...)` --
 * never a real listening socket (that is `db.test.ts`'s job, black-box,
 * for `/health` alone). Nothing here reaches the network: Pactly's own
 * challenge/JWT machinery is pure local cryptography plus a real, temporary
 * SQLite database (`openDatabase(":memory:")`) for the replay guard. Covers
 * the story's own Acceptance Criteria end to end at the HTTP boundary,
 * including the "the anchor's JWT never appears in this backend's own
 * responses" manual check turned into an assertion (trivially true here
 * since this story wires no route that ever touches the anchor JWT, but
 * asserted anyway so a later story that reuses `/auth/verify` cannot
 * regress it unnoticed), and the patch round's two HTTP-boundary gaps: the
 * expired-challenge 401 branch, and a replayed signed challenge.
 */
import "./testConfigEnv.js";
import { sessionJwt } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { Keypair, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

import { createApp, requirePactlyAuth, type Variables } from "../src/app.js";
import { config } from "../src/config.js";
import { closeDatabase, openTestDatabase, type OpenDatabaseResult } from "./helpers.js";

function signChallenge(challengeXdr: string, wallet: Keypair): string {
  const tx = TransactionBuilder.fromXdr(challengeXdr, config.stellarNetworkPassphrase) as Transaction;
  tx.sign(wallet);
  return tx.toXdr();
}

/** A throwaway app with one route behind `requirePactlyAuth` -- this
 * story's own middleware, exercised through Hono's real request pipeline.
 * No production route needs authorization yet (Epic 3/4's job), so there
 * is nothing to protect in `createApp()` itself; this is the same pattern
 * a later story's route will follow. */
function createProtectedTestApp(db: OpenDatabaseResult["db"] = openTestDatabase().db) {
  const app = new Hono<{ Variables: Variables }>();
  app.use("*", async (c, next) => { c.set("db", db); await next(); });
  app.get("/protected", requirePactlyAuth, (c) => c.json({ walletAddress: c.get("walletAddress") }));
  return app;
}

test("POST /auth/challenge returns a challenge transaction for a valid public key", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const wallet = Keypair.random();
    const response = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: wallet.publicKey() }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { transaction: string };
    assert.equal(typeof body.transaction, "string");
    const tx = new Transaction(body.transaction, config.stellarNetworkPassphrase);
    assert.equal(tx.operations[0]?.source, wallet.publicKey());
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/challenge rejects a missing publicKey with 400", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/challenge rejects a malformed publicKey with 400, not a stack trace", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: "not-a-real-account" }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, "invalid_account");
  } finally {
    closeDatabase(result);
  }
});

test("chain of custody over HTTP: challenge -> signed -> verified -> Pactly JWT usable against requirePactlyAuth", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const wallet = Keypair.random();

    const challengeResponse = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: wallet.publicKey() }),
    });
    const { transaction } = (await challengeResponse.json()) as { transaction: string };
    const signedXdr = signChallenge(transaction, wallet);

    const verifyResponse = await app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: signedXdr }),
    });
    assert.equal(verifyResponse.status, 200);
    const verifyBody = (await verifyResponse.json()) as Record<string, unknown>;
    assert.equal(verifyBody.walletAddress, wallet.publicKey());
    assert.equal(typeof verifyBody.token, "string");
    // Only the Pactly session (issue #237: JWT, renewal token, session id,
    // expiry) and the wallet address it names ever leave this endpoint.
    assert.deepEqual(
      new Set(Object.keys(verifyBody)),
      new Set(["token", "walletAddress", "renewalToken", "sessionId", "expiresAt"]),
    );

    const protectedApp = createProtectedTestApp(result.db);
    const protectedResponse = await protectedApp.request("/protected", {
      headers: { authorization: `Bearer ${verifyBody.token}` },
    });
    assert.equal(protectedResponse.status, 200);
    const protectedBody = (await protectedResponse.json()) as { walletAddress: string };
    assert.equal(protectedBody.walletAddress, wallet.publicKey());
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/verify rejects a challenge signed by the wrong wallet with 401", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const named = Keypair.random();
    const impostor = Keypair.random();

    const challengeResponse = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: named.publicKey() }),
    });
    const { transaction } = (await challengeResponse.json()) as { transaction: string };
    const signedByImpostor = signChallenge(transaction, impostor);

    const verifyResponse = await app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: signedByImpostor }),
    });
    assert.equal(verifyResponse.status, 401);
    const body = (await verifyResponse.json()) as { code: string };
    assert.equal(body.code, "challenge_invalid");
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/verify rejects an expired challenge with 401 challenge_expired, not a 500", async (t) => {
  const result = openTestDatabase();
  try {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const app = createApp(result.db);
    const wallet = Keypair.random();

    const challengeResponse = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: wallet.publicKey() }),
    });
    const { transaction } = (await challengeResponse.json()) as { transaction: string };
    const signedXdr = signChallenge(transaction, wallet);

    // Past the challenge's own ~5 minute window plus the SDK's own 5 minute
    // grace period.
    t.mock.timers.tick(601_000);

    const verifyResponse = await app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: signedXdr }),
    });
    assert.equal(verifyResponse.status, 401);
    const body = (await verifyResponse.json()) as { code: string };
    assert.equal(body.code, "challenge_expired");
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/verify rejects a replayed signed challenge with 401 challenge_replayed", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const wallet = Keypair.random();

    const challengeResponse = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: wallet.publicKey() }),
    });
    const { transaction } = (await challengeResponse.json()) as { transaction: string };
    const signedXdr = signChallenge(transaction, wallet);

    const verifyOnce = () =>
      app.request("/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transaction: signedXdr }),
      });

    const firstResponse = await verifyOnce();
    assert.equal(firstResponse.status, 200);
    const firstBody = (await firstResponse.json()) as { token: string };

    // The exact scenario the live HTTP probe demonstrated: the same signed
    // envelope, POSTed a second time, used to return 200 with a fresh
    // token.
    const secondResponse = await verifyOnce();
    assert.equal(secondResponse.status, 401);
    const secondBody = (await secondResponse.json()) as { code: string; token?: string };
    assert.equal(secondBody.code, "challenge_replayed");
    assert.equal(secondBody.token, undefined);
    assert.notEqual(firstBody.token, undefined);
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/verify rejects a missing transaction with 400", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
  } finally {
    closeDatabase(result);
  }
});

test("requirePactlyAuth rejects a request with no Authorization header", async () => {
  const protectedApp = createProtectedTestApp();
  const response = await protectedApp.request("/protected");
  assert.equal(response.status, 401);
  const body = (await response.json()) as { code: string };
  assert.equal(body.code, "unauthorized");
});

test("requirePactlyAuth rejects a tampered bearer token", async () => {
  const protectedApp = createProtectedTestApp();
  const response = await protectedApp.request("/protected", {
    headers: { authorization: "Bearer not.a.realtoken" },
  });
  assert.equal(response.status, 401);
});

test("requirePactlyAuth accepts a lowercase 'bearer' scheme (RFC 7235 is case-insensitive)", async () => {
  const protectedApp = createProtectedTestApp();
  const wallet = Keypair.random();
  const { issuePactlyJwt } = await import("../src/auth/challenge.js");
  const token = await sessionJwt(wallet.publicKey());

  const response = await protectedApp.request("/protected", {
    headers: { authorization: `bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { walletAddress: string };
  assert.equal(body.walletAddress, wallet.publicKey());
});

test("every response carries the API's security headers", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    for (const path of ["/health", "/no-such-route"]) {
      const { headers } = await app.request(path);
      assert.equal(headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(headers.get("Referrer-Policy"), "no-referrer");
      assert.equal(headers.get("X-Frame-Options"), "DENY");
      assert.match(headers.get("Content-Security-Policy") ?? "", /^default-src 'none'; frame-ancestors 'none'/);
      assert.equal(headers.get("Strict-Transport-Security"), null);
    }
  } finally {
    closeDatabase(result);
  }
});

test("Strict-Transport-Security is sent over HTTPS, and a forwarded scheme counts only from a trusted proxy", async () => {
  const result = openTestDatabase();
  try {
    const hsts = async (trustProxy: boolean, url: string, forwarded?: string) => {
      const response = await createApp(result.db, { trustProxy }).request(url, {
        headers: forwarded ? { "X-Forwarded-Proto": forwarded } : {},
      });
      return response.headers.has("Strict-Transport-Security");
    };
    assert.equal(await hsts(false, "https://api.example/health"), true);
    assert.equal(await hsts(true, "http://api.example/health", "https"), true);
    assert.equal(await hsts(false, "http://api.example/health", "https"), false);
    assert.equal(await hsts(true, "http://api.example/health", "http"), false);
  } finally {
    closeDatabase(result);
  }
});

const corsHeaders = (response: Response) =>
  [...response.headers.keys()].filter((name) => name.startsWith("access-control-"));

test("only a listed origin gets CORS headers", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db, { allowedOrigins: ["https://app.example"] });
    const allowed = await app.request("/health", { headers: { Origin: "https://app.example" } });
    assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), "https://app.example");
    assert.equal(allowed.headers.get("Access-Control-Allow-Credentials"), null);
    assert.match(allowed.headers.get("Vary") ?? "", /Origin/);

    const refused = [
      "https://evil.example",
      "https://app.example.evil.example",
      "https://vercel.app.evil.example",
      "https://any.vercel.app",
      "http://app.example",
      "https://app.example:8443",
      "http://localhost:5173",
      "null",
    ];
    for (const origin of refused) {
      const response = await app.request("/health", { headers: { Origin: origin } });
      assert.equal(response.status, 200);
      assert.deepEqual(corsHeaders(response), [], origin);
      assert.match(response.headers.get("Vary") ?? "", /Origin/);
    }
    const missing = await app.request("/health");
    assert.equal(missing.status, 200);
    assert.deepEqual(corsHeaders(missing), []);
  } finally {
    closeDatabase(result);
  }
});

test("a preflight lists the API's own methods and headers, for a listed origin only", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db, { allowedOrigins: ["https://app.example"] });
    const preflight = (origin: string, path: string) =>
      app.request(path, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });

    for (const path of ["/bookings", "/no-such-route"]) {
      const allowed = await preflight("https://app.example", path);
      assert.equal(allowed.status, 204);
      assert.equal(allowed.headers.get("Access-Control-Allow-Methods"), "GET,POST,PUT,PATCH,DELETE");
      assert.equal(
        allowed.headers.get("Access-Control-Allow-Headers")?.toLowerCase(),
        "authorization,content-type,idempotency-key,x-pactly-assertion",
      );
      assert.equal(allowed.headers.get("X-Content-Type-Options"), "nosniff");

      const refused = await preflight("https://evil.example", path);
      assert.equal(refused.status, 404);
      assert.deepEqual(corsHeaders(refused), []);
    }
  } finally {
    closeDatabase(result);
  }
});

test("Security headers are present on all routes including auth endpoints", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const wallet = Keypair.random();
    
    // Test on auth challenge endpoint
    const challengeResponse = await app.request("/auth/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: wallet.publicKey() }),
    });
    assert.equal(challengeResponse.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(challengeResponse.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(challengeResponse.headers.get("X-Frame-Options"), "DENY");
    
    // Test on categories endpoint
    const categoriesResponse = await app.request("/categories");
    assert.equal(categoriesResponse.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(categoriesResponse.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(categoriesResponse.headers.get("X-Frame-Options"), "DENY");
  } finally {
    closeDatabase(result);
  }
});
