/**
 * Issue #258: provider cash-out SEP-12 identity routes. Covers route ordering
 * (`GET /identity` before `/:id`) and idempotency on `POST /identity`.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";

import { config } from "../src/config.js";
import { createApp } from "../src/app.js";
import type { AnchorFetchLike } from "../src/anchor/http.js";
import { upsertAnchorJwt } from "../src/db/anchorJwts.js";
import { closeDatabase, openTestDatabase, seedProviderProfile, sessionJwt } from "./helpers.js";

function fakeJwt(sub: string, expiresInSeconds = 86_400): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub, iat: now, exp: now + expiresInSeconds })).toString("base64url");
  return `${header}.${payload}.unsigned`;
}

async function authHeader(walletAddress: string): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await sessionJwt(walletAddress)}`, "content-type": "application/json" };
}

interface IdentityState {
  putCalls: Array<Record<string, unknown>>;
  status?: string;
  putStatus?: string;
}

function makeIdentityRouter(state: IdentityState): AnchorFetchLike {
  const home = config.anchorHomeDomain;
  const toml = `
WEB_AUTH_ENDPOINT="https://${home}/auth"
SIGNING_KEY="GDCM7BQVFI7YFRKJZW7VP2QRTGGQBZIVIMSQ3EYKPXKN2ZFOZ6RA6OFY"
KYC_SERVER="https://${home}/sep12"
ANCHOR_QUOTE_SERVER="https://${home}/sep38"
`;
  return async (url, init) => {
    const parsed = new URL(url);
    const json = (status: number, body: unknown) => ({
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    });
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => toml };
    }
    if (parsed.pathname === "/sep12/customer") {
      if (init?.method === "PUT") {
        state.putCalls.push(init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {});
        // Default keeps NEEDS_INFO so the request ends at a 409 identity
        // response without opening a withdrawal; tests can set putStatus.
        state.status = state.putStatus ?? "NEEDS_INFO";
        return json(200, { status: state.status });
      }
      const status = state.status ?? "NEEDS_INFO";
      return json(200, {
        status,
        fields: status === "NEEDS_INFO"
          ? [{ id: "full_name", type: "text", description: "Full name", required: true }]
          : [],
        existing: {},
      });
    }
    throw new Error(`unexpected URL in test: ${url}`);
  };
}

test("GET /me/provider/cash-out/identity reaches the identity route, not /:id", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    await upsertAnchorJwt(result.db, {
      walletAddress: provider,
      jwt: fakeJwt(provider),
      expiresAt: Date.now() + 60_000,
      updatedAt: Date.now(),
    });
    const state: IdentityState = { putCalls: [] };
    const app = createApp(result.db, { cashOutDeps: { fetchImpl: makeIdentityRouter(state) } });
    const response = await app.request("/me/provider/cash-out/identity", {
      headers: await authHeader(provider),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      status: string;
      fields: Array<{ id: string }>;
      existing: Record<string, unknown>;
    };
    assert.equal(body.status, "NEEDS_INFO");
    assert.equal(body.fields[0]?.id, "full_name");
    assert.deepEqual(body.existing, {});
  } finally {
    closeDatabase(result);
  }
});

test("POST /me/provider/cash-out/identity is idempotent and runs the anchor PUT once per key", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    await upsertAnchorJwt(result.db, {
      walletAddress: provider,
      jwt: fakeJwt(provider),
      expiresAt: Date.now() + 60_000,
      updatedAt: Date.now(),
    });
    const state: IdentityState = { putCalls: [] };
    const app = createApp(result.db, { cashOutDeps: { fetchImpl: makeIdentityRouter(state) } });
    const headers = {
      ...await authHeader(provider),
      "Idempotency-Key": "cash-out-identity-key-1",
    };
    const body = JSON.stringify({ amount: "5000000", fields: { full_name: "Jane Doe" } });

    const first = await app.request("/me/provider/cash-out/identity", { method: "POST", headers, body });
    assert.equal(first.status, 409);
    const firstBody = (await first.json()) as { needsIdentity: boolean; fields: Array<{ id: string }> };
    assert.equal(firstBody.needsIdentity, true);
    assert.equal(firstBody.fields[0]?.id, "full_name");
    assert.equal(state.putCalls.length, 1);
    assert.deepEqual(state.putCalls[0], { account: provider, full_name: "Jane Doe" });

    const replay = await app.request("/me/provider/cash-out/identity", { method: "POST", headers, body });
    assert.equal(replay.status, 409);
    const replayBody = (await replay.json()) as { needsIdentity: boolean; fields: Array<{ id: string }> };
    assert.equal(replayBody.needsIdentity, true);
    assert.equal(replayBody.fields[0]?.id, "full_name");
    assert.equal(state.putCalls.length, 1, "a replay must not repeat the anchor PUT");
  } finally {
    closeDatabase(result);
  }
});

test("POST /me/provider/cash-out refuses non-ACCEPTED SEP-12 customers without opening a withdrawal", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    await upsertAnchorJwt(result.db, {
      walletAddress: provider,
      jwt: fakeJwt(provider),
      expiresAt: Date.now() + 60_000,
      updatedAt: Date.now(),
    });
    const cases: Array<{ status: string; putStatus?: string }> = [
      { status: "PROCESSING" },
      { status: "PENDING", putStatus: "PENDING" },
      { status: "MYSTERY", putStatus: "MYSTERY" },
      { status: "REJECTED" },
    ];
    for (const scenario of cases) {
      const state: IdentityState = { putCalls: [], status: scenario.status, putStatus: scenario.putStatus };
      const app = createApp(result.db, { cashOutDeps: { fetchImpl: makeIdentityRouter(state) } });
      const response = await app.request("/me/provider/cash-out", {
        method: "POST",
        headers: await authHeader(provider),
        body: JSON.stringify({ amount: "5000000" }),
      });
      assert.equal(response.status, 502, `${scenario.status} must not open a withdrawal`);
      const body = (await response.json()) as { code: string };
      assert.equal(body.code, "ANCHOR_KYC_FAILED");
      const list = await app.request("/me/provider/cash-outs", { headers: await authHeader(provider) });
      assert.equal(list.status, 200);
      const listBody = (await list.json()) as { cashOuts: unknown[] };
      assert.equal(listBody.cashOuts.length, 0, "no cash-out row is created for a non-ACCEPTED customer");
    }
  } finally {
    closeDatabase(result);
  }
});
