/**
 * Issue #248: the two admin routes for reconciler anomalies -- listing with
 * filters, and acknowledging one with a note recorded in the admin decision
 * audit. Any non-admin is refused.
 */
import "./testConfigEnv.js";
import { sessionJwt } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";
import { recordEscrowAnomalySync, acknowledgeEscrowAnomaly } from "../src/db/escrowAnomalies.js";
import { countAdminDecisionAudit, listAdminDecisionAudit } from "../src/db/adminDecisionAudit.js";

const TEST_ADMIN_WALLET = "GADMIN1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";

test("GET /admin/escrow-anomalies lists open anomalies and filters by kind, state and booking", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const token = await sessionJwt(TEST_ADMIN_WALLET);

    recordEscrowAnomalySync(result.db, {
      bookingId: "booking-a",
      contractId: "contract-a",
      kind: "invalid-ledger-seq",
      reason: "non-integer lastLedgerSeq",
      ledgerSeq: "100",
      now: 1_000,
    });
    recordEscrowAnomalySync(result.db, {
      bookingId: "booking-b",
      contractId: "contract-b",
      kind: "resolved-without-decision",
      reason: "resolved on chain, no decision",
      now: 1_000,
    });

    const all = await app.request("/admin/escrow-anomalies", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(all.status, 200);
    const allBody = (await all.json()) as { anomalies: Array<{ contractId: string }> };
    assert.equal(allBody.anomalies.length, 2);

    const byKind = await app.request("/admin/escrow-anomalies?kind=invalid-ledger-seq", {
      headers: { authorization: `Bearer ${token}` },
    });
    const byKindBody = (await byKind.json()) as { anomalies: Array<{ contractId: string }> };
    assert.deepEqual(byKindBody.anomalies.map((row) => row.contractId), ["contract-a"]);

    const byBooking = await app.request("/admin/escrow-anomalies?bookingId=booking-b", {
      headers: { authorization: `Bearer ${token}` },
    });
    const byBookingBody = (await byBooking.json()) as { anomalies: Array<{ contractId: string }> };
    assert.deepEqual(byBookingBody.anomalies.map((row) => row.contractId), ["contract-b"]);
  } finally {
    closeDatabase(result);
  }
});

test("POST /admin/escrow-anomalies/:id/acknowledge sets the acknowledgement and records the audit row", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const token = await sessionJwt(TEST_ADMIN_WALLET);

    recordEscrowAnomalySync(result.db, {
      bookingId: "booking-a",
      contractId: "contract-a",
      kind: "invalid-balance",
      reason: "balance is not a decimal",
      now: 1_000,
    });
    const listed = await app.request("/admin/escrow-anomalies", { headers: { authorization: `Bearer ${token}` } });
    const { anomalies } = (await listed.json()) as { anomalies: Array<{ id: string }> };
    const id = anomalies[0]!.id;

    const response = await app.request(`/admin/escrow-anomalies/${id}/acknowledge`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ note: "known upstream format change" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { acknowledged: true });

    const resolvedList = await app.request("/admin/escrow-anomalies?state=all", {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await resolvedList.json()) as {
      anomalies: Array<{ id: string; acknowledgedAt: number | null; acknowledgedBy: string | null; note: string | null }>;
    };
    const row = body.anomalies.find((item) => item.id === id);
    assert.ok(row?.acknowledgedAt);
    assert.equal(row?.acknowledgedBy, TEST_ADMIN_WALLET);
    assert.equal(row?.note, "known upstream format change");

    assert.equal(await countAdminDecisionAudit(result.db), 1);
    const audit = await listAdminDecisionAudit(result.db, 10);
    assert.equal(audit[0]?.action, "acknowledge-anomaly");
    assert.equal(audit[0]?.targetId, id);
    assert.equal(audit[0]?.reason, "known upstream format change");
  } finally {
    closeDatabase(result);
  }
});

test("POST /admin/escrow-anomalies/:id/acknowledge returns 404 for an unknown id", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const token = await sessionJwt(TEST_ADMIN_WALLET);
    const response = await app.request("/admin/escrow-anomalies/no-such-id/acknowledge", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ note: "x" }),
    });
    assert.equal(response.status, 404);
    assert.equal(await countAdminDecisionAudit(result.db), 0);
  } finally {
    closeDatabase(result);
  }
});

test("a non-admin is refused on both anomaly routes", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const nonAdmin = Keypair.random();
    const token = await sessionJwt(nonAdmin.publicKey());
    recordEscrowAnomalySync(result.db, {
      bookingId: null,
      contractId: "contract-a",
      kind: "unrequested-contract",
      reason: "not requested",
      now: 1_000,
    });

    const list = await app.request("/admin/escrow-anomalies", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(list.status, 404);
    const listed = await app.request("/admin/escrow-anomalies", { headers: { authorization: `Bearer ${await sessionJwt(TEST_ADMIN_WALLET)}` } });
    const { anomalies } = (await listed.json()) as { anomalies: Array<{ id: string }> };
    const ack = await app.request(`/admin/escrow-anomalies/${anomalies[0]!.id}/acknowledge`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ note: "x" }),
    });
    assert.equal(ack.status, 404);
    assert.equal(await acknowledgeEscrowAnomaly(result.db, anomalies[0]!.id, TEST_ADMIN_WALLET, null, Date.now()), true);
  } finally {
    closeDatabase(result);
  }
});
