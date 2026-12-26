/**
 * Issue #361: server-inserted link-preview tags, the sitemap and robots.txt.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";

import { createApp } from "../src/app.js";
import { providerProfiles } from "../src/db/schema.js";
import { SEO_PHOTO_IDS, escapeHtml, renderIndexWithMeta, genericMeta } from "../src/services/seo.js";
import { closeDatabase, openTestDatabase, seedCategory, seedProviderProfile } from "./helpers.js";

const ORIGIN = "https://pactly.example";
const INDEX = '<!doctype html><html><head><meta charset="UTF-8" /><title>Pactly</title></head><body><div id="root"></div></body></html>';

async function setup() {
  const result = openTestDatabase();
  const app = createApp(result.db, { seo: { publicOrigin: ORIGIN, loadIndexHtml: async () => INDEX } });
  const categoryId = await seedCategory(result);
  return { result, app, categoryId };
}

test("an approved shop's page carries its own title, description, canonical and Open Graph tags", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const id = await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: "Marmara Hair",
      title: "Stylist",
      location: "Kadikoy",
      priceAmount: "125000000",
    });
    const res = await app.request(`/seo/provider/${id}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.match(res.headers.get("cache-control") ?? "", /s-maxage=60/);
    const html = await res.text();
    assert.ok(html.includes("<title>Marmara Hair · Pactly</title>"));
    assert.ok(html.includes(`<link rel="canonical" href="${ORIGIN}/providers/${id}" />`));
    assert.ok(html.includes('<meta property="og:title" content="Marmara Hair · Pactly" />'));
    assert.ok(html.includes("Stylist"));
    assert.ok(html.includes("Kadikoy"));
    assert.ok(html.includes("from 12.5 USDC"));
    assert.ok(html.includes('<meta name="twitter:card" content="summary" />'));
    assert.ok(!html.includes("noindex"));
    assert.ok(html.includes('<div id="root"></div>'), "the built page itself is untouched");
  } finally {
    closeDatabase(result);
  }
});

test("a shop with a shipped photo gets an image and the large card", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const id = "demo-elif-aydin";
    await seedProviderProfile(result, { id, categoryId, isApproved: true, displayName: "Elif" });
    const html = await (await app.request(`/seo/provider/${id}`)).text();
    assert.ok(html.includes(`<meta property="og:image" content="${ORIGIN}/providers/${id}.jpg" />`));
    assert.ok(html.includes("summary_large_image"));
  } finally {
    closeDatabase(result);
  }
});

test("shop-controlled text is escaped in every tag and cannot break out of an attribute", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const id = await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: '"><script>alert(1)</script>',
      title: "<img src=x onerror=alert(2)>",
      location: "A & B 'quoted'",
    });
    const html = await (await app.request(`/seo/provider/${id}`)).text();
    assert.ok(!html.includes("<script>alert(1)"));
    assert.ok(!html.includes("<img src=x"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("A &amp; B &#39;quoted&#39;"));
    assert.ok(!/content="[^"]*"[^>]*"><script/.test(html));
  } finally {
    closeDatabase(result);
  }
});

test("an unapproved, suspended or unknown shop gets only the generic tags", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const pending = await seedProviderProfile(result, { categoryId, isApproved: false, displayName: "Secret Pending" });
    const suspended = await seedProviderProfile(result, { categoryId, isApproved: true, displayName: "Secret Suspended" });
    await result.db.update(providerProfiles).set({ suspendedAt: 1 }).where(eq(providerProfiles.id, suspended));
    for (const id of [pending, suspended, "does-not-exist"]) {
      const html = await (await app.request(`/seo/provider/${id}`)).text();
      assert.ok(!html.includes("Secret"), id);
      assert.ok(html.includes("<title>Pactly</title>"), id);
      assert.ok(html.includes(`href="${ORIGIN}/"`), id);
    }
  } finally {
    closeDatabase(result);
  }
});

test("the sitemap lists the landing page, discovery and approved unsuspended shops only", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const ok = await seedProviderProfile(result, { categoryId, isApproved: true });
    const pending = await seedProviderProfile(result, { categoryId, isApproved: false });
    const suspended = await seedProviderProfile(result, { categoryId, isApproved: true });
    await result.db.update(providerProfiles).set({ suspendedAt: 1 }).where(eq(providerProfiles.id, suspended));
    const res = await app.request("/seo/sitemap.xml");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/xml/);
    const xml = await res.text();
    assert.ok(xml.startsWith('<?xml version="1.0"'));
    assert.ok(xml.includes(`<loc>${ORIGIN}/</loc>`));
    assert.ok(xml.includes(`<loc>${ORIGIN}/discover</loc>`));
    assert.ok(xml.includes(`<loc>${ORIGIN}/providers/${ok}</loc>`));
    assert.ok(!xml.includes(pending));
    assert.ok(!xml.includes(suspended));
    assert.ok(!xml.includes("/proof/") && !xml.includes("/book/") && !xml.includes("/panel/"));
  } finally {
    closeDatabase(result);
  }
});

test("robots.txt keeps crawlers out of signed-in and per-booking areas and names the sitemap", async () => {
  const { result, app } = await setup();
  try {
    const text = await (await app.request("/seo/robots.txt")).text();
    for (const path of ["/api/", "/book/", "/me/", "/panel/", "/admin/", "/proof/"]) {
      assert.ok(text.includes(`Disallow: ${path}`), path);
    }
    assert.ok(text.includes(`Sitemap: ${ORIGIN}/sitemap.xml`));
  } finally {
    closeDatabase(result);
  }
});

test("a repeat request inside the cache window does not read the shop again", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const id = await seedProviderProfile(result, { categoryId, isApproved: true, displayName: "First Name" });
    assert.ok((await (await app.request(`/seo/provider/${id}`)).text()).includes("First Name"));
    await result.db.update(providerProfiles).set({ displayName: "Second Name" }).where(eq(providerProfiles.id, id));
    assert.ok((await (await app.request(`/seo/provider/${id}`)).text()).includes("First Name"), "served from cache");
  } finally {
    closeDatabase(result);
  }
});

test("an unavailable index.html gives 503 instead of a broken page", async () => {
  const result = openTestDatabase();
  const app = createApp(result.db, {
    seo: {
      publicOrigin: ORIGIN,
      loadIndexHtml: async () => {
        throw new Error("down");
      },
    },
  });
  try {
    assert.equal((await app.request("/seo/provider/x")).status, 503);
  } finally {
    closeDatabase(result);
  }
});

test("escapeHtml and renderIndexWithMeta handle the awkward cases", () => {
  assert.equal(escapeHtml(`<>&"'`), "&lt;&gt;&amp;&quot;&#39;");
  const out = renderIndexWithMeta("<html><head></head></html>", { ...genericMeta(ORIGIN), noindex: true });
  assert.ok(out.includes("<title>Pactly</title>"), "adds a title when there is none");
  assert.ok(out.includes('<meta name="robots" content="noindex, nofollow" />'));
  const dollar = renderIndexWithMeta(INDEX, { ...genericMeta(ORIGIN), title: "Cost $& $1 shop" });
  assert.ok(dollar.includes("<title>Cost $&amp; $1 shop</title>"), "replacement text is not treated as a pattern");
});

test("the photo list matches the frontend's, and vercel.json routes the paths and sets noindex", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const photos = readFileSync(resolve(here, "../../frontend/src/lib/providerPhotos.ts"), "utf8");
  const listed = [...photos.matchAll(/"(demo-[a-z-]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual([...SEO_PHOTO_IDS].sort(), listed);

  const vercel = JSON.parse(readFileSync(resolve(here, "../../vercel.json"), "utf8")) as {
    rewrites: Array<{ source: string; destination: string }>;
    headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };
  const dest = (source: string) => vercel.rewrites.find((r) => r.source === source)?.destination;
  assert.equal(dest("/sitemap.xml"), "/api?path=seo/sitemap.xml");
  assert.equal(dest("/robots.txt"), "/api?path=seo/robots.txt");
  const providerRule = vercel.rewrites.find((r) => r.destination === "/api?path=seo/provider/:id");
  assert.ok(providerRule);
  const re = new RegExp(`^${providerRule.source.replace(":id", "").replace("/providers/", "/providers/")}$`.replace("((?!apply$)[^/]+)", "((?!apply$)[^/]+)"));
  assert.ok(re.test("/providers/abc-123"));
  assert.ok(!re.test("/providers/apply"));
  const robots = vercel.headers.find((h) => h.headers.some((x) => x.key === "X-Robots-Tag"));
  assert.ok(robots);
  for (const path of ["proof", "me", "panel", "admin", "book"]) {
    assert.ok(robots.source.includes(path), path);
  }
});

test("the preview routes carry the site policy themselves, so /api/seo/provider/<id> cannot be framed", async () => {
  const { result, app, categoryId } = await setup();
  try {
    const id = await seedProviderProfile(result, { categoryId, isApproved: true, displayName: "Marmara Hair" });
    // `/api/seo/provider/<id>` reaches the function as `/seo/provider/<id>`,
    // past the header rule `vercel.json` applies to every non-/api path.
    for (const path of [`/seo/provider/${id}`, "/seo/provider/unknown-shop", "/seo/sitemap.xml", "/seo/robots.txt"]) {
      const res = await app.request(path);
      assert.equal(res.status, 200, path);
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes("frame-ancestors 'none'"), `${path}: ${csp}`);
      assert.ok(csp.includes("default-src 'self'") && csp.includes("script-src 'self'"), `${path}: ${csp}`);
      assert.equal(res.headers.get("x-frame-options"), "DENY", path);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    }
    const vercel = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../vercel.json"), "utf8")) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const site = vercel.headers.flatMap((h) => h.headers).find((x) => x.key === "Content-Security-Policy")!.value;
    const served = (await app.request(`/seo/provider/${id}`)).headers.get("content-security-policy") ?? "";
    assert.deepEqual(served.split("; ").sort(), site.split("; ").sort(), "the same directives as the site policy");
  } finally {
    closeDatabase(result);
  }
});
