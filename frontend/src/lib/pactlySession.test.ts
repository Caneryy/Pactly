import assert from "node:assert/strict";
import { test } from "node:test";
import { apiGet } from "../api/client.js";
import { clearSession, readSession, writeSession } from "./pactlySession.js";

function withStorage(): () => void {
  const values = new Map<string, string>();
  const previous = globalThis.sessionStorage;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
  });
  return () => {
    clearSession();
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: previous });
  };
}

test("an expired response rotates once and retries the original request once", async () => {
  const restore = withStorage();
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  writeSession({ token: "old", walletAddress: "G-WALLET", renewalToken: "renew-old", expiresAt: Date.now() + 120_000 });
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    calls.push(path);
    if (path === "/api/auth/renew") return Response.json({ token: "new", renewalToken: "renew-new", expiresAt: Date.now() + 300_000 });
    const auth = new Headers(init?.headers).get("authorization");
    if (auth === "Bearer old") return Response.json({ code: "session_expired", message: "expired" }, { status: 401 });
    assert.equal(auth, "Bearer new");
    return Response.json({ ok: true });
  };
  try {
    assert.deepEqual(await apiGet("/me/account", "old"), { ok: true });
    assert.deepEqual(calls, ["/api/me/account", "/api/auth/renew", "/api/me/account"]);
    assert.equal(readSession()?.renewalToken, "renew-new");
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test("a second expired response is returned without another retry", async () => {
  const restore = withStorage();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let renewals = 0;
  writeSession({ token: "old", walletAddress: "G-WALLET", renewalToken: "renew-old", expiresAt: Date.now() + 120_000 });
  globalThis.fetch = async (input) => {
    if (String(input) === "/api/auth/renew") {
      renewals++;
      return Response.json({ token: "new", renewalToken: "renew-new", expiresAt: Date.now() + 300_000 });
    }
    requests++;
    return Response.json({ code: "session_expired", message: "expired" }, { status: 401 });
  };
  try {
    await assert.rejects(() => apiGet("/me/account", "old"), { code: "session_expired", status: 401 });
    assert.equal(requests, 2);
    assert.equal(renewals, 1);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test("a stored session renews in the background before access expiry", async () => {
  const restore = withStorage();
  const originalFetch = globalThis.fetch;
  let renewals = 0;
  globalThis.fetch = async () => {
    renewals++;
    return Response.json({ token: "new", renewalToken: "renew-new", expiresAt: Date.now() + 300_000 });
  };
  try {
    writeSession({ token: "old", walletAddress: "G-WALLET", renewalToken: "renew-old", expiresAt: Date.now() + 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(renewals, 1);
    assert.equal(readSession()?.token, "new");
  } finally { globalThis.fetch = originalFetch; restore(); }
});
