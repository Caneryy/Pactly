import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  applyRangeSelection,
  buildGridDays,
  describeGridCell,
  gridGeometry,
  isBlocked,
  moveGridFocus,
  selectionAnnouncement,
} from "./availabilityGrid.js";
import { groupSlotsByDay } from "./time.js";
import { AvailabilityGrid } from "../components/AvailabilityGrid.js";
import { SlotChip } from "../components/SlotChip.js";

const ZONE = "Europe/Istanbul";
const NOW = Math.floor(Date.now() / 1000) - 60;

test("buildGridDays offers 15-minute cells in the next 14 days", () => {
  const days = buildGridDays(NOW, ZONE);
  assert.ok(days.length > 0 && days.length <= 14);
  const first = days[0]!;
  assert.equal(first.cells.length > 0, true);
  assert.equal(first.cells[1]! - first.cells[0]!, 15 * 60);
  assert.ok(first.dayAriaLabel.length > first.dayLabel.length);
});

test("describeGridCell names the shop-local date, time, zone and state", () => {
  const instant = Date.UTC(2026, 11, 28, 12, 0, 0) / 1000;
  const available = describeGridCell(instant, ZONE, "available");
  assert.match(available, /Monday, December 28, 2026/);
  assert.match(available, /3:00 PM/);
  assert.match(available, /Europe\/Istanbul/);
  assert.match(available, /available$/);
  assert.match(describeGridCell(instant, ZONE, "selected"), /selected$/);
  assert.match(describeGridCell(instant, ZONE, "blocked"), /unavailable$/);
});

test("moveGridFocus supports arrows, Home/End, Ctrl+Home/End and PageUp/PageDown", () => {
  const days = buildGridDays(NOW, ZONE);
  const geometry = gridGeometry(days);
  assert.equal(moveGridFocus(geometry, 0, "ArrowRight"), 1);
  assert.equal(moveGridFocus(geometry, 1, "ArrowLeft"), 0);
  const rowLength = geometry.rows[0]!.length;
  const below = geometry.cells[rowLength]!;
  assert.equal(moveGridFocus(geometry, 0, "ArrowDown"), geometry.cells.findIndex((c) => c.startsAt === below.startsAt));
  assert.equal(moveGridFocus(geometry, belowIndex(geometry), "ArrowUp"), 0);
  assert.equal(moveGridFocus(geometry, 3, "Home"), 0);
  assert.equal(moveGridFocus(geometry, 0, "End"), rowLength - 1);
  assert.equal(moveGridFocus(geometry, 3, "Home", true), 0);
  assert.equal(moveGridFocus(geometry, 0, "End", true), geometry.cells.length - 1);
  const pageDown = moveGridFocus(geometry, 0, "PageDown");
  assert.ok(pageDown >= rowLength);
  assert.equal(moveGridFocus(geometry, pageDown, "PageUp") >= 0, true);
  // Movement clamps at the edges instead of wrapping.
  assert.equal(moveGridFocus(geometry, 0, "ArrowLeft"), 0);
  assert.equal(moveGridFocus(geometry, geometry.cells.length - 1, "ArrowRight"), geometry.cells.length - 1);
});

function belowIndex(geometry: ReturnType<typeof gridGeometry>): number {
  return geometry.cells.findIndex((cell) => cell.row === 1);
}

test("range selection adds and removes inclusive ranges and respects session overlap", () => {
  const days = buildGridDays(NOW, ZONE);
  const geometry = gridGeometry(days);
  // Session length 15 minutes allows adjacent 15-minute start times.
  const selected = applyRangeSelection(geometry, 0, 3, new Set(), 15 * 60, "add");
  assert.deepEqual([...selected].sort((a, b) => a - b), [0, 1, 2, 3].map((i) => geometry.cells[i]!.startsAt));
  assert.equal(isBlocked(geometry.cells[4]!.startsAt, selected, 30 * 60), true);
  const removed = applyRangeSelection(geometry, 1, 2, selected, 15 * 60, "remove");
  assert.equal(removed.has(geometry.cells[1]!.startsAt), false);
  assert.equal(removed.has(geometry.cells[2]!.startsAt), false);
  assert.equal(removed.has(geometry.cells[0]!.startsAt), true);
  // A 30-minute session blocks selecting the next adjacent start time.
  const single = applyRangeSelection(geometry, 0, 1, new Set(), 30 * 60, "add");
  assert.equal(single.size, 1);
});

test("selection announcements include the shop-local date/time and count", () => {
  const instant = Date.UTC(2026, 11, 28, 12, 0, 0) / 1000;
  assert.match(selectionAnnouncement(2, instant, ZONE), /Monday, December 28/);
  assert.match(selectionAnnouncement(2, instant, ZONE), /2 slots selected/);
  assert.match(selectionAnnouncement(1), /^1 slot selected/);
});

test("groupSlotsByDay groups by the shop timezone's calendar day", () => {
  // 22:30 UTC on Dec 28 is 01:30 on Dec 29 in Istanbul.
  const late = Date.UTC(2026, 11, 28, 22, 30) / 1000;
  const early = Date.UTC(2026, 11, 29, 8, 0) / 1000;
  const groups = groupSlotsByDay([late, early], ZONE);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.dateISO, "2026-12-29");
  assert.deepEqual(groups[0]!.slots, [late, early]);
  assert.match(groups[0]!.dayAriaLabel, /Tuesday, December 29, 2026/);
});

test("AvailabilityGrid renders ARIA grid structure, roving tabindex, names and live region", () => {
  const days = buildGridDays(NOW, ZONE);
  const firstStartsAt = days[0]!.cells[0]!;
  const html = renderToStaticMarkup(
    createElement(AvailabilityGrid, {
      days,
      selectedSlots: new Set([firstStartsAt]),
      sessionSeconds: 30 * 60,
      timeZone: ZONE,
      onSelectionChange: () => {},
    }),
  );
  assert.match(html, /role="grid"/);
  assert.match(html, /role="row"/);
  assert.match(html, /role="rowheader"/);
  assert.match(html, /role="gridcell"/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /aria-selected="true"/);
  assert.match(html, /aria-label="[^"]*Europe\/Istanbul, selected"/);
  assert.match(html, /aria-disabled="true"/);
  // Exactly one grid cell is in the tab order: the roving tabindex.
  const tabbable = html.match(/role="gridcell"[^>]*tabindex="0"|tabindex="0"[^>]*role="gridcell"/g) ?? [];
  assert.equal(tabbable.length, 1);
  assert.match(html, /Availability grid in Europe\/Istanbul/);
});

test("SlotChip accessible name carries full day, shop timezone and state", () => {
  const instant = Date.UTC(2026, 11, 28, 12, 0, 0) / 1000;
  const html = renderToStaticMarkup(
    createElement(SlotChip, { startsAt: instant, timeZone: ZONE, selected: true, onSelect: () => {} }),
  );
  assert.match(html, /aria-label="[^"]*Monday, December 28, 2026[^"]*Europe\/Istanbul[^"]*selected"/);
  assert.match(html, /aria-pressed="true"/);
});
