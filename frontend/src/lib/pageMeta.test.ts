import assert from "node:assert/strict";
import { test } from "node:test";

import { pageMetaFor } from "./pageMeta.js";

test("signed-in and per-booking routes are noindex", () => {
  for (const path of ["/proof/abc", "/me/bookings", "/panel/profile", "/admin/applications", "/book/shop-1"]) {
    assert.equal(pageMetaFor(path).noindex, true, path);
  }
});

test("public routes are indexable", () => {
  for (const path of ["/", "/discover", "/providers/apply", "/providers/shop-1"]) {
    assert.equal(pageMetaFor(path).noindex, false, path);
  }
});

test("a shop page takes its name into the title, and falls back to the app name", () => {
  assert.equal(pageMetaFor("/providers/shop-1", "Marmara Hair").title, "Marmara Hair · Pactly");
  assert.equal(pageMetaFor("/providers/shop-1").title, "Pactly");
  assert.equal(pageMetaFor("/providers/apply", "ignored").title, "Open a shop · Pactly");
});

test("known routes have their own titles and unknown ones the app name", () => {
  assert.equal(pageMetaFor("/discover").title, "Discover · Pactly");
  assert.equal(pageMetaFor("/nowhere").title, "Pactly");
});
