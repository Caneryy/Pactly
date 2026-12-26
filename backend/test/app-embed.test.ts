/**
 * Issue #360: only the embed route may be framed, only by the origins the shop
 * lists, and the shop manages that list with validation.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { Keypair } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { providerProfiles } from "../src/db/schema.js";
import { EMBED_CSP_BASE, MAX_EMBED_ORIGINS, normalizeEmbedOrigin } from "../src/services/embed.js";
import { closeDatabase, openTestDatabase, seedCategory, seedProviderProfile, sessionJwt } from "./helpers.js";

const PAGE = '<!doctype html><html><head><title>Pactly widget</title></head><body><div id="embed"></div></body></html>';

async function world() {
  const result = openTestDatabase();
  const app = createApp(result.db, { embed: { loadEmbedHtml: async () => PAGE } });
  const categoryId = await seedCategory(result);
  const wallet = Keypair.random().publicKey();
  const providerId = await seedProviderProfile(result, { categoryId, isApproved: true, walletAddress: wallet });
  const token = await sessionJwt(wallet);
  const call = (method: string, path: string, body?: unknown, t: string | null = token) =>
    app.request(path, {
      method,
      headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { result, app, providerId, token, call, categoryId };
}

test("a shop that lists nobody gets a frame that refuses to render", async () => {
  const w = await world();
  try {
    const res = await w.app.request(`/embed/${w.providerId}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal(res.headers.get("x-frame-options"), null);
    assert.ok((await res.text()).includes('name="robots" content="noindex, nofollow"'));
  } finally {
    closeDatabase(w.result);
  }
});

test("only the origins the shop lists (and Pactly itself, for the preview) may frame the embed", async () => {
  const w = await world();
  try {
    assert.equal((await w.call("POST", "/me/provider/embed-origins", { origin: "https://shop.example" })).status, 201);
    assert.equal((await w.call("POST", "/me/provider/embed-origins", { origin: "https://www.shop.example" })).status, 201);
    const csp = (await w.app.request(`/embed/${w.providerId}`)).headers.get("content-security-policy") ?? "";
    assert.match(csp, /frame-ancestors 'self' https:\/\/shop\.example https:\/\/www\.shop\.example(;|$)/);
    assert.ok(!csp.includes("evil.example"));
    assert.ok(csp.startsWith(EMBED_CSP_BASE));
  } finally {
    closeDatabase(w.result);
  }
});

test("every other route still refuses framing", async () => {
  const w = await world();
  try {
    await w.call("POST", "/me/provider/embed-origins", { origin: "https://shop.example" });
    for (const path of ["/health", `/providers/${w.providerId}`, "/categories"]) {
      const res = await w.app.request(path);
      assert.equal(res.headers.get("x-frame-options"), "DENY", path);
      assert.ok(!(res.headers.get("content-security-policy") ?? "").includes("shop.example"), path);
    }
    const embed = await w.app.request(`/embed/${w.providerId}`);
    assert.equal(embed.headers.get("x-frame-options"), null, "the embed page is the one response that may be framed");
  } finally {
    closeDatabase(w.result);
  }
});

test("an unapproved, suspended or unknown shop is never framable, even with origins listed", async () => {
  const w = await world();
  try {
    await w.call("POST", "/me/provider/embed-origins", { origin: "https://shop.example" });
    await w.result.db.update(providerProfiles).set({ suspendedAt: 1 }).where(eq(providerProfiles.id, w.providerId));
    const pending = await seedProviderProfile(w.result, { categoryId: w.categoryId, isApproved: false });
    for (const id of [w.providerId, pending, "nope"]) {
      const csp = (await w.app.request(`/embed/${id}`)).headers.get("content-security-policy") ?? "";
      assert.match(csp, /frame-ancestors 'none'/, id);
    }
  } finally {
    closeDatabase(w.result);
  }
});

test("origins are exact scheme and host: wildcards, paths, http and junk are refused", async () => {
  const w = await world();
  try {
    for (const bad of ["*.shop.example", "https://*.shop.example", "https://shop.example/page", "https://shop.example/", "http://shop.example", "ftp://shop.example", "shop.example", "", "https://user:pw@shop.example", "javascript:alert(1)", 42]) {
      const res = await w.call("POST", "/me/provider/embed-origins", { origin: bad });
      assert.equal(res.status, 400, String(bad));
      assert.equal(((await res.json()) as { code: string }).code, "INVALID_ORIGIN");
    }
    const list = (await (await w.call("GET", "/me/provider/embed-origins")).json()) as { origins: string[] };
    assert.deepEqual(list.origins, []);
  } finally {
    closeDatabase(w.result);
  }
});

test("origins are normalised, de-duplicated, removable and capped", async () => {
  const w = await world();
  try {
    await w.call("POST", "/me/provider/embed-origins", { origin: "HTTPS://Shop.Example" });
    await w.call("POST", "/me/provider/embed-origins", { origin: "https://shop.example" });
    let list = (await (await w.call("GET", "/me/provider/embed-origins")).json()) as { origins: string[]; providerId: string };
    assert.deepEqual(list.origins, ["https://shop.example"]);
    assert.equal(list.providerId, w.providerId);
    const removed = await w.call("DELETE", `/me/provider/embed-origins?origin=${encodeURIComponent("https://shop.example")}`);
    assert.deepEqual(((await removed.json()) as { origins: string[] }).origins, []);
    for (let i = 0; i < MAX_EMBED_ORIGINS; i += 1) {
      assert.equal((await w.call("POST", "/me/provider/embed-origins", { origin: `https://s${i}.example` })).status, 201);
    }
    const over = await w.call("POST", "/me/provider/embed-origins", { origin: "https://one-too-many.example" });
    assert.equal(over.status, 409);
    assert.equal(((await over.json()) as { code: string }).code, "TOO_MANY_ORIGINS");
    list = (await (await w.call("GET", "/me/provider/embed-origins")).json()) as typeof list;
    assert.equal(list.origins.length, MAX_EMBED_ORIGINS);
  } finally {
    closeDatabase(w.result);
  }
});

test("the list needs a sign-in and belongs to the shop that owns it", async () => {
  const w = await world();
  try {
    assert.equal((await w.call("GET", "/me/provider/embed-origins", undefined, null)).status, 401);
    const other = await sessionJwt(Keypair.random().publicKey());
    assert.equal((await w.call("GET", "/me/provider/embed-origins", undefined, other)).status, 404);
    assert.equal((await w.call("POST", "/me/provider/embed-origins", { origin: "https://x.example" }, other)).status, 404);
  } finally {
    closeDatabase(w.result);
  }
});

test("http is accepted only for a local host outside production", () => {
  assert.equal(normalizeEmbedOrigin("http://localhost:5173", true), "http://localhost:5173");
  assert.throws(() => normalizeEmbedOrigin("http://localhost:5173", false));
  assert.throws(() => normalizeEmbedOrigin("http://shop.example", true));
  assert.throws(() => normalizeEmbedOrigin("https://a;sandbox", true));
  assert.throws(() => normalizeEmbedOrigin("https://a,b.example", true));
});

test("an unavailable widget page gives 503", async () => {
  const result = openTestDatabase();
  const app = createApp(result.db, {
    embed: {
      loadEmbedHtml: async () => {
        throw new Error("down");
      },
    },
  });
  try {
    assert.equal((await app.request("/embed/x")).status, 503);
  } finally {
    closeDatabase(result);
  }
});

test("vercel.json: the embed path is rewritten to the function and is the only path left out of frame-ancestors 'none'", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const vercel = JSON.parse(readFileSync(resolve(here, "../../vercel.json"), "utf8")) as {
    rewrites: Array<{ source: string; destination: string }>;
    headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };
  assert.equal(vercel.rewrites.find((r) => r.source === "/embed/:id")?.destination, "/api?path=embed/:id");
  const csp = vercel.headers.find((h) => h.headers.some((x) => x.key === "Content-Security-Policy"));
  assert.ok(csp);
  const value = csp.headers.find((x) => x.key === "Content-Security-Policy")!.value;
  assert.ok(value.includes("frame-ancestors 'none'"));
  assert.equal(value.replace("frame-ancestors 'none'; ", ""), EMBED_CSP_BASE, "the widget's policy is the site's, minus the framing rule");
  const pattern = new RegExp(`^${csp.source}$`);
  assert.ok(pattern.test("/discover") && pattern.test("/providers/abc") && pattern.test("/proof/1"));
  assert.ok(!pattern.test("/embed/abc"));
  // Only the single-segment widget path is exempt: anything else under
  // /embed/ falls through to the app's index.html and keeps the site policy.
  assert.ok(pattern.test("/embed/a/b") && pattern.test("/embed/") && pattern.test("/embed") && pattern.test("/embed/abc/"));
  assert.ok(pattern.test("/embedded") && pattern.test("/embed/a/b/c"));
  assert.ok(!pattern.test("/api/health"));
});
