import "./testConfigEnvAdmin.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Keypair } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile } from "./helpers.js";
import { bookings, availabilitySlots } from "../src/db/schema.js";
import { recordReconcilerAnomalySync } from "../src/db/reconcilerAnomalies.js";
import { listAdminDecisionAudit } from "../src/db/adminDecisionAudit.js";
import { DISPUTE_RESOLVER_ADMIN_WALLET } from "./testConfigEnvAdmin.js";

const NOW = Math.floor(Date.now() / 1000);

test("admin operations groups causes, paginates, filters, audits actions, and rejects non-admins", async () => {
  const result = openTestDatabase();
  try {
    const providerProfileId = await seedProviderProfile(result, { isApproved: true, displayName: "Stuck Shop" });
    const client = Keypair.random().publicKey();

    // Two unconfirmed submissions (for pagination).
    const unconfirmedA = await seedBooking(result, { providerProfileId, clientWalletAddress: client });
    const unconfirmedB = await seedBooking(result, { providerProfileId, clientWalletAddress: client });
    for (const id of [unconfirmedA, unconfirmedB]) {
      await result.db
        .update(bookings)
        .set({ deploySubmittedAt: NOW - 7200, escrowDeployTxHash: "abc123", escrowContractId: "C".repeat(56) })
        .where(eq(bookings.id, id));
    }

    // Stale reconciliation.
    const stale = await seedBooking(result, { providerProfileId, clientWalletAddress: client });
    await result.db
      .update(bookings)
      .set({ escrowState: "locked", escrowContractId: "C".repeat(56), escrowReconciledAt: NOW - 7200 })
      .where(eq(bookings.id, stale));

    // Completed transfer with no lock.
    const transferNoLock = await seedBooking(result, { providerProfileId, clientWalletAddress: client });
    await result.db
      .update(bookings)
      .set({ escrowState: null, anchorDepositStatus: "completed" })
      .where(eq(bookings.id, transferNoLock));

    // Slot conflict: two locked bookings on the same slot.
    const slotId = "slot-conflict-1";
    await result.db.insert(availabilitySlots).values({
      id: slotId,
      providerProfileId,
      startsAt: NOW + 3600,
      withdrawnAt: null,
      createdAt: Date.now(),
    });
    const conflictA = await seedBooking(result, { providerProfileId, clientWalletAddress: client });
    const conflictB = await seedBooking(result, { providerProfileId, clientWalletAddress: client });
    await result.db.update(bookings).set({ slotId, escrowState: "locked" }).where(eq(bookings.id, conflictA));
    await result.db.update(bookings).set({ slotId, escrowState: "locked" }).where(eq(bookings.id, conflictB));

    // Open anomaly.
    const anomalyId = recordReconcilerAnomalySync(result.db, {
      bookingId: stale,
      contractId: "C".repeat(56),
      reason: "row mismatch",
      ledgerSeq: "42",
      now: NOW * 1000,
    });

    const app = createApp(result.db, {
      reconcilerListEscrows: async () => ({ data: [], hasMore: false, nextCursor: null }),
      reconcilerPlatformAddress: Keypair.random().publicKey(),
    });
    const adminToken = await issuePactlyJwt(DISPUTE_RESOLVER_ADMIN_WALLET);
    const nonAdminToken = await issuePactlyJwt(Keypair.random().publicKey());
    const headers = { authorization: `Bearer ${adminToken}` };

    const list = await app.request("/admin/operations", { headers });
    assert.equal(list.status, 200);
    const body = (await list.json()) as {
      groups: Array<{ cause: string; total: number; entries: Array<{ bookingId: string; timeline: unknown[] }> }>;
      total: number;
      jobs: unknown[];
      feePayer: { address: string | null };
    };
    const byCause = new Map(body.groups.map((group) => [group.cause, group]));
    assert.equal(byCause.get("unconfirmed_submission")?.total, 2);
    assert.ok(byCause.get("stale_reconciliation")?.entries.some((entry) => entry.bookingId === stale));
    assert.ok(byCause.get("completed_transfer_no_lock")?.entries.some((entry) => entry.bookingId === transferNoLock));
    assert.ok(byCause.get("open_anomaly")?.entries.some((entry) => entry.bookingId === stale));
    assert.ok(byCause.get("slot_conflict")?.total !== undefined);
    const staleEntry = byCause.get("stale_reconciliation")!.entries.find((entry) => entry.bookingId === stale)!;
    assert.ok(staleEntry.timeline.length > 0);
    assert.ok(Array.isArray(body.jobs));
    assert.ok("feePayer" in body);

    // Pagination and filter.
    const paged = await app.request("/admin/operations?page=2&limit=1", { headers });
    const pagedBody = (await paged.json()) as { groups: Array<{ cause: string; entries: unknown[] }> };
    const unconfirmedGroup = pagedBody.groups.find((group) => group.cause === "unconfirmed_submission");
    assert.equal(unconfirmedGroup?.entries.length, 1);
    const filtered = await app.request("/admin/operations?cause=open_anomaly", { headers });
    const filteredBody = (await filtered.json()) as { groups: Array<{ cause: string }> };
    assert.deepEqual(filteredBody.groups.map((group) => group.cause), ["open_anomaly"]);
    const byShop = await app.request("/admin/operations?shop=Stuck%20Shop", { headers });
    assert.equal(byShop.status, 200);

    // Actions write audit rows.
    const reconcile = await app.request(`/admin/operations/bookings/${unconfirmedA}/reconcile`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ reason: "operator checked" }),
    });
    assert.equal(reconcile.status, 200);

    const recheck = await app.request(`/admin/operations/bookings/${unconfirmedB}/recheck-submission`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ reason: "re-checked" }),
    });
    assert.equal(recheck.status, 200);

    const release = await app.request(`/admin/operations/bookings/${transferNoLock}/release-hold`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ reason: "cannot complete" }),
    });
    assert.equal(release.status, 200);

    const ack = await app.request(`/admin/operations/anomalies/${anomalyId}/acknowledge`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ note: "checked manually" }),
    });
    assert.equal(ack.status, 200);

    const audit = await listAdminDecisionAudit(result.db);
    const actions = new Set(audit.map((row) => row.action));
    for (const expected of ["reconcile-booking", "recheck-submission", "release-hold", "acknowledge-anomaly"]) {
      assert.ok(actions.has(expected as never), `missing audit action ${expected}`);
    }
    assert.ok(audit.every((row) => row.adminWallet === DISPUTE_RESOLVER_ADMIN_WALLET));

    // Non-admin gets the same 404 NOT_ADMIN envelope.
    const forbidden = await app.request("/admin/operations", {
      headers: { authorization: `Bearer ${nonAdminToken}` },
    });
    assert.equal(forbidden.status, 404);
    const forbiddenBody = (await forbidden.json()) as { code: string };
    assert.equal(forbiddenBody.code, "NOT_ADMIN");

    // A locked booking's hold cannot be released by an admin.
    const lockedRelease = await app.request(`/admin/operations/bookings/${stale}/release-hold`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(lockedRelease.status, 409);
  } finally {
    closeDatabase(result);
  }
});
