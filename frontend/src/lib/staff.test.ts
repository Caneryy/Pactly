import { test } from "node:test";
import assert from "node:assert/strict";

import type { PublicStaff } from "../api/types";
import { ANY_STAFF, resolveStaffChoice, slotsForChoice, staffQuery, weeklyHoursToSlots } from "./staff";

const staff: PublicStaff[] = [
  { id: "a", displayName: "Ayse", bio: "", slots: [100, 300] },
  { id: "b", displayName: "Burak", bio: "", slots: [100, 200] },
];

test("an unknown or missing ?staff= value means any available", () => {
  assert.equal(resolveStaffChoice(null, staff), ANY_STAFF);
  assert.equal(resolveStaffChoice("nobody", staff), ANY_STAFF);
  assert.equal(resolveStaffChoice("a", staff), "a");
  assert.equal(resolveStaffChoice("a", undefined), ANY_STAFF);
});

test("slots follow the choice; any available shows every offered start once", () => {
  const all = [100, 200, 300];
  assert.deepEqual(slotsForChoice(all, staff, ANY_STAFF), all);
  assert.deepEqual(slotsForChoice(all, staff, "b"), [100, 200]);
  assert.deepEqual(slotsForChoice(all, undefined, "b"), all);
});

test("the booking link only carries a staff choice when one was made", () => {
  assert.equal(staffQuery(ANY_STAFF), "");
  assert.equal(staffQuery("a b"), "&staff=a%20b");
});

test("weekly hours become back-to-back sessions on the chosen weekdays, in the future only", () => {
  const now = Math.floor(new Date(2030, 0, 6, 12, 0).getTime() / 1000); // a Sunday noon, local time
  const slots = weeklyHoursToSlots({ days: [1, 2], from: "09:00", to: "11:00", sessionMinutes: 30, daysAhead: 7 }, now);
  assert.equal(slots.length, 8, "Mon and Tue, four 30-minute sessions each");
  const first = new Date(slots[0]! * 1000);
  assert.deepEqual([first.getDay(), first.getHours(), first.getMinutes()], [1, 9, 0]);
  assert.ok(slots.every((s) => s > now));
  assert.deepEqual(weeklyHoursToSlots({ days: [0], from: "09:00", to: "11:00", sessionMinutes: 60, daysAhead: 1 }, now), [], "today's hours have passed");
});

test("bad hours produce no slots instead of a partial set", () => {
  const base = { days: [1], sessionMinutes: 60, daysAhead: 14 };
  assert.deepEqual(weeklyHoursToSlots({ ...base, from: "11:00", to: "09:00" }), []);
  assert.deepEqual(weeklyHoursToSlots({ ...base, from: "09:10", to: "17:00" }), []);
  assert.deepEqual(weeklyHoursToSlots({ ...base, from: "9:00", to: "17:00" }), []);
});
