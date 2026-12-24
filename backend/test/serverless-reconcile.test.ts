/**
 * Drives the serverless reconcile decision extracted from `api/index.ts`.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { decideServerlessReconcile } from "../src/escrow/trustless-work/serverlessReconcile.js";
import { configureTrustlessWorkCircuit, resetTrustlessWorkCircuit } from "../src/escrow/trustless-work/circuit.js";
import { saveCircuitRecord } from "../src/db/trustlessWorkCircuit.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

test("serverless reconcile runs for a named booking when the breaker is closed", async () => {
  resetTrustlessWorkCircuit();
  const result = openTestDatabase();
  try {
    const decision = await decideServerlessReconcile(result.db, "/api/bookings/booking-1", 1_000_000);
    assert.equal(decision.runReconcile, true);
    assert.equal(decision.bookingId, "booking-1");
    assert.equal(decision.reason, "run");
  } finally {
    resetTrustlessWorkCircuit();
    closeDatabase(result);
  }
});

test("serverless reconcile is skipped when the breaker is open", async () => {
  resetTrustlessWorkCircuit();
  const result = openTestDatabase();
  try {
    const nowMs = Date.now();
    configureTrustlessWorkCircuit({ db: result.db, openMs: 60_000 });
    await saveCircuitRecord(result.db, {
      state: "open",
      consecutiveFailures: 5,
      openedAtMs: nowMs,
      probeInFlight: false,
      lastReconcileAtMs: null,
    });
    const decision = await decideServerlessReconcile(result.db, "/api/bookings/booking-1", nowMs + 100);
    assert.equal(decision.runReconcile, false);
    assert.equal(decision.reason, "breaker-open");
  } finally {
    resetTrustlessWorkCircuit();
    closeDatabase(result);
  }
});

test("serverless reconcile is skipped when one completed within the minimum interval", async () => {
  resetTrustlessWorkCircuit();
  const result = openTestDatabase();
  try {
    configureTrustlessWorkCircuit({ db: result.db });
    await saveCircuitRecord(result.db, {
      state: "closed",
      consecutiveFailures: 0,
      openedAtMs: null,
      probeInFlight: false,
      lastReconcileAtMs: 1_000_000,
    });
    const decision = await decideServerlessReconcile(result.db, "/api/bookings/booking-1", 1_000_100);
    assert.equal(decision.runReconcile, false);
    assert.equal(decision.reason, "min-interval");
  } finally {
    resetTrustlessWorkCircuit();
    closeDatabase(result);
  }
});

test("serverless reconcile does not fan out to every booking when the path names none", async () => {
  resetTrustlessWorkCircuit();
  const result = openTestDatabase();
  try {
    const decision = await decideServerlessReconcile(result.db, "/api/me/bookings", 1_000_000);
    assert.equal(decision.runReconcile, false);
    assert.equal(decision.reason, "no-booking");
  } finally {
    resetTrustlessWorkCircuit();
    closeDatabase(result);
  }
});
