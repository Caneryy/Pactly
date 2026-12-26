import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bookingUrl,
  groupSlots,
  heightEvent,
  neutralMessage,
  parentTargetOrigin,
  providerIdFromPath,
  slotChosenEvent,
} from "./model.js";

const DAY = 86_400;
const MONDAY_9_UTC = Date.UTC(2027, 0, 4, 9, 0, 0) / 1000;

test("groups the next open times by the shop's own day, capped", () => {
  const slots = [MONDAY_9_UTC + 3600, MONDAY_9_UTC, MONDAY_9_UTC + DAY, MONDAY_9_UTC + 2 * DAY, MONDAY_9_UTC + 3 * DAY];
  const days = groupSlots(slots, "UTC", 3, 6);
  assert.equal(days.length, 3);
  assert.equal(days[0]!.label, "Mon 4 Jan");
  assert.deepEqual(days[0]!.slots.map((s) => s.label), ["09:00", "10:00"]);
  const capped = groupSlots(Array.from({ length: 10 }, (_, i) => MONDAY_9_UTC + i * 600), "UTC", 3, 4);
  assert.equal(capped[0]!.slots.length, 4);
});

test("uses the shop's timezone, and falls back to UTC for a bad one", () => {
  assert.equal(groupSlots([MONDAY_9_UTC], "Europe/Istanbul")[0]!.slots[0]!.label, "12:00");
  assert.equal(groupSlots([MONDAY_9_UTC], "Not/AZone")[0]!.slots[0]!.label, "09:00");
});

test("the booking link goes to the normal booking page with the slot preselected", () => {
  assert.equal(bookingUrl("https://pactly.example", "shop 1", 1234), "https://pactly.example/book/shop%201?slot=1234");
});

test("reads the provider id from /embed/:id only", () => {
  assert.equal(providerIdFromPath("/embed/abc"), "abc");
  assert.equal(providerIdFromPath("/embed/abc/"), "abc");
  assert.equal(providerIdFromPath("/embed/"), undefined);
  assert.equal(providerIdFromPath("/providers/abc"), undefined);
});

test("events carry only a type, a height and a slot, and are tagged as Pactly's", () => {
  assert.deepEqual(heightEvent(100.2), { source: "pactly-embed", version: 1, type: "height", height: 101 });
  assert.deepEqual(slotChosenEvent("p", 5), { source: "pactly-embed", version: 1, type: "slot-chosen", providerId: "p", startsAt: 5 });
});

test("posts to the embedding page's origin when it is known", () => {
  assert.equal(parentTargetOrigin(["https://shop.example"], ""), "https://shop.example");
  assert.equal(parentTargetOrigin(undefined, "https://shop.example/page?x=1"), "https://shop.example");
  assert.equal(parentTargetOrigin(undefined, ""), "*");
  assert.equal(parentTargetOrigin(["null"], "not a url"), "*");
});

test("neutral messages for a missing, paused or empty shop; none when there are slots", () => {
  const base = { displayName: "Marmara", timezone: "UTC", slots: [1], bookingsPaused: false };
  assert.match(neutralMessage(undefined, true) ?? "", /not taking bookings/);
  assert.match(neutralMessage({ ...base, isApproved: false }, false) ?? "", /not taking bookings/);
  assert.match(neutralMessage({ ...base, bookingsPaused: true, slots: [] }, false) ?? "", /paused/);
  assert.match(neutralMessage({ ...base, slots: [] }, false) ?? "", /No open times/);
  assert.equal(neutralMessage(base, false), null);
});

test("the widget never listens for messages from the page that embeds it", async () => {
  const { readFileSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "main.ts"), "utf8");
  assert.ok(!/addEventListener\(\s*["']message["']/.test(source));
  assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(source), "no cookies or storage");
});
