import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase, closeDatabase } from "../src/db/client.js";
import { recordConflictWarningIfNewSync } from "../src/db/bookings.js";

test("conflict warning dedupe survives reopening the database", () => {
  const directory = mkdtempSync(join(tmpdir(), "pactly-conflict-dedupe-"));
  const path = join(directory, "db.sqlite");
  const pair = { slotId: "slot-1", bookingIdA: "booking-b", bookingIdB: "booking-a" };
  const first = openDatabase(path);
  try {
    assert.equal(recordConflictWarningIfNewSync(first.db, pair, 100), true);
  } finally {
    closeDatabase(first);
  }
  const restarted = openDatabase(path);
  try {
    assert.equal(recordConflictWarningIfNewSync(restarted.db, { ...pair, bookingIdA: "booking-a", bookingIdB: "booking-b" }, 200), false);
  } finally {
    closeDatabase(restarted);
    rmSync(directory, { recursive: true, force: true });
  }
});
