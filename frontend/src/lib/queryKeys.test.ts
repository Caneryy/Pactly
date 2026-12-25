import assert from "node:assert/strict";
import { test } from "node:test";

import { pollWhile, queryKeys, STALE_TIMES } from "../api/keys";
import { mutationDefinitions } from "../api/mutations";

test("session-scoped keys include the wallet", () => {
  assert.deepEqual(queryKeys.me.bookings("GWALLET"), ["me", "bookings", "GWALLET"]);
  assert.deepEqual(queryKeys.booking("b1", "GWALLET"), ["bookings", "b1", "GWALLET"]);
  assert.notDeepEqual(queryKeys.me.bookings("GA"), queryKeys.me.bookings("GB"));
  assert.notDeepEqual(queryKeys.admin.disputes("GA"), queryKeys.admin.disputes("GB"));
});

test("key factory groups by resource", () => {
  assert.deepEqual(queryKeys.providers.list({ category: "barber" }), [
    "providers",
    "list",
    { category: "barber" },
  ]);
  assert.deepEqual(queryKeys.me.cashOutBalance("G"), ["me", "provider", "cash-out", "G", "balance"]);
});

test("every mutation declares invalidations", () => {
  const ctx = { wallet: "GWALLET", bookingId: "b1", providerId: "p1" };
  for (const [name, definition] of Object.entries(mutationDefinitions)) {
    const keys = definition.invalidates(ctx);
    assert.ok(keys.length > 0, `${name} declares no invalidations`);
    for (const key of keys) assert.ok(Array.isArray(key) && key.length > 0, name);
  }
});

test("optimistic mutations are only immediately-known results", () => {
  const optimistic = Object.entries(mutationDefinitions)
    .filter(([, d]) => d.optimistic)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(optimistic, ["cancelHold", "saveShop", "silenceBookingReminder", "unsaveShop"]);
});

test("polling stops when inactive; stale times are per resource", () => {
  assert.equal(pollWhile(true, 2000), 2000);
  assert.equal(pollWhile(false, 2000), false);
  assert.ok(STALE_TIMES.rate >= 60_000);
  assert.ok(STALE_TIMES.bookings < STALE_TIMES.categories);
});
