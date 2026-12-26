/**
 * Issue #249: runner tick that reconciles every built-but-unconfirmed
 * balance payment and cash-out transfer against the Stellar ledger.
 */
import type { ResolveUsdcAssetOptions, UsdcAsset } from "../anchor/usdc.js";
import { listBookingsWithUnconfirmedBalancePayment } from "../db/bookings.js";
import type { Db } from "../db/client.js";
import {
  listCashOutsWithUnconfirmedPayment,
} from "../db/cashOuts.js";
import type { TransactionLookupDeps } from "../payments/stellar.js";
import {
  reconcileBookingBalancePayment,
  type PaymentReconcileOutcome,
} from "./booking.js";
import { reconcileCashOutPayment } from "./cashOut.js";

export interface PaymentReconcilerDeps extends TransactionLookupDeps {
  now?: number;
  resolveUsdcAsset?: (options?: ResolveUsdcAssetOptions) => Promise<UsdcAsset>;
  log?: (message: string) => void;
}

export interface PaymentReconcilerSummary {
  bookingsChecked: number;
  cashOutsChecked: number;
  confirmed: number;
  failed: number;
  released: number;
  pending: number;
  mismatched: number;
  alreadySettled: number;
}

function addOutcome(summary: PaymentReconcilerSummary, outcome: PaymentReconcileOutcome): void {
  switch (outcome) {
    case "confirmed":
      summary.confirmed += 1;
      return;
    case "failed":
      summary.failed += 1;
      return;
    case "released":
      summary.released += 1;
      return;
    case "pending":
    case "unavailable":
      summary.pending += 1;
      return;
    case "mismatch":
      summary.mismatched += 1;
      return;
    case "already_settled":
      summary.alreadySettled += 1;
      return;
    case "none":
      return;
  }
}

export async function reconcilePendingPaymentsOnce(
  db: Db,
  deps: PaymentReconcilerDeps = {},
): Promise<PaymentReconcilerSummary> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const log = deps.log ?? ((message: string) => console.error(message));
  const summary: PaymentReconcilerSummary = {
    bookingsChecked: 0,
    cashOutsChecked: 0,
    confirmed: 0,
    failed: 0,
    released: 0,
    pending: 0,
    mismatched: 0,
    alreadySettled: 0,
  };

  const bookings = await listBookingsWithUnconfirmedBalancePayment(db);
  for (const booking of bookings) {
    summary.bookingsChecked += 1;
    try {
      const outcome = await reconcileBookingBalancePayment(db, booking.id, { ...deps, now, log });
      addOutcome(summary, outcome);
    } catch (error) {
      summary.pending += 1;
      log(
        `[payment-reconciler] booking ${booking.id} lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const cashOuts = await listCashOutsWithUnconfirmedPayment(db);
  for (const row of cashOuts) {
    summary.cashOutsChecked += 1;
    try {
      const outcome = await reconcileCashOutPayment(db, row.id, { ...deps, now, log });
      addOutcome(summary, outcome);
    } catch (error) {
      summary.pending += 1;
      log(
        `[payment-reconciler] cash-out ${row.id} lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return summary;
}
