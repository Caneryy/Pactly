import assert from "node:assert/strict";
import { test } from "node:test";

import { applyBookingStreamEvent } from "./bookingStream.js";
import { filterOperations, groupOperationsByCause, timelineForEntry } from "./adminOperations.js";

test("booking stream event updates a cached booking view", () => {
  const view = { id: "b1", escrowState: null as string | null, balanceState: "unpaid", pendingAction: "fund" };
  const next = applyBookingStreamEvent(view, {
    bookingId: "b1",
    type: "escrow_transition",
    escrowState: "locked",
    lifecycleAction: "funded",
  });
  assert.equal(next.escrowState, "locked");
  assert.equal(next.pendingAction, "fund");
});

test("booking stream event updates a cached list and leaves other bookings alone", () => {
  const data = {
    bookings: [
      { id: "b1", escrowState: null as string | null, balanceState: "unpaid" },
      { id: "b2", escrowState: "locked" as string | null, balanceState: "unpaid" },
    ],
  };
  const next = applyBookingStreamEvent(data, {
    bookingId: "b1",
    type: "balance_state",
    balanceState: "paid_cash",
  });
  assert.equal(next.bookings[0]?.balanceState, "paid_cash");
  assert.equal(next.bookings[1]?.balanceState, "unpaid");
});

test("admin operations groups and sorts timeline events", () => {
  const groups = groupOperationsByCause([
    {
      cause: "open_anomaly",
      total: 1,
      entries: [
        {
          bookingId: "b1",
          causes: ["open_anomaly", "slot_conflict"],
          shop: { id: "p1", displayName: "Shop One" },
          providerProfileId: "p1",
          clientWalletAddress: "GCLIENT",
          escrowState: "locked",
          balanceState: "unpaid",
          contractId: "C1",
          slotStartsAt: 10,
          holdExpiresAt: null,
          lastReconciledAt: null,
          deploySubmittedAt: null,
          anchorStatus: null,
          timeline: [
            { type: "reconciled_transition", at: 20, label: "later" },
            { type: "hold_created", at: 10, label: "earlier" },
          ],
        },
      ],
    },
  ]);
  assert.equal(groups[0]?.label, "Open reconciler anomaly");
  const timeline = timelineForEntry(groups[0]!.entries[0]!);
  assert.deepEqual(timeline.map((event) => event.label), ["earlier", "later"]);
  assert.equal(filterOperations(groups[0]!.entries, { cause: "open_anomaly" }).length, 1);
  assert.equal(filterOperations(groups[0]!.entries, { shop: "shop one" }).length, 1);
  assert.equal(filterOperations(groups[0]!.entries, { cause: "stale_reconciliation" }).length, 0);
});
