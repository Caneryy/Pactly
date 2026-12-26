/**
 * Issue #252: the runner polls open anchor deposits and cash-outs. Browser
 * GET routes read the stored row and do not call the anchor.
 *
 * Overlap is prevented by the `anchor-poll` job lease in `jobs/registry.ts`.
 */
import { fetchSep6Transaction, type Sep6Transaction } from "../anchor/sep6-deposit.js";
import { fetchSep24Transaction } from "../anchor/sep24.js";
import type { AnchorFetchLike } from "../anchor/http.js";
import {
  listOpenAnchorDeposits,
  listOpenCashOuts,
  recordAnchorStatusTransition,
  releaseHoldWithReason,
  setCashOutNeedsReauth,
  setDepositNeedsReauth,
} from "../db/anchorPoll.js";
import { extendHoldExpiresAt, getBookingById, setAnchorDeposit, type BookingRow } from "../db/bookings.js";
import { appendAuditEntrySync, auditedTransaction } from "../db/auditLog.js";
import { getCashOutById, updateCashOutSync, type CashOutRow } from "../db/cashOuts.js";
import type { Db } from "../db/client.js";
import { recordEscrowEventForBothParties } from "../db/escrowEvents.js";
import { getProviderProfileById } from "../db/providerProfiles.js";
import type { HoldReleaseReason } from "../db/schema.js";
import { getFreshAnchorJwt } from "./auth.js";
import { HOLD_DURATION_SECONDS } from "./booking.js";

export const ANCHOR_POLL_CALL_CAP = 8;
export const MAX_HOLD_EXTENSION_SECONDS = 60 * 60;
const FINAL_DEPOSIT = new Set(["completed", "error", "expired", "refunded", "no_market", "too_small", "too_large"]);

export interface AnchorPollDeps {
  fetchImpl?: AnchorFetchLike;
  now?: () => number;
  callCap?: number;
}

function pollIntervalSeconds(ageSeconds: number): number {
  if (ageSeconds < 120) return 15;
  if (ageSeconds < 600) return 60;
  return 300;
}

function ageSeconds(createdAtMs: number, nowMs: number): number {
  return Math.max(0, Math.floor(nowMs / 1000) - Math.floor(createdAtMs / 1000));
}

function due(lastUpdatedSeconds: number | null, createdAtMs: number, nowMs: number): boolean {
  if (lastUpdatedSeconds === null) return true;
  const nowSeconds = Math.floor(nowMs / 1000);
  return nowSeconds - lastUpdatedSeconds >= pollIntervalSeconds(ageSeconds(createdAtMs, nowMs));
}

function releaseReason(status: string): HoldReleaseReason | undefined {
  if (status === "expired") return "transfer-expired";
  if (status === "refunded") return "transfer-refunded";
  if (status === "error" || status === "no_market" || status === "too_small" || status === "too_large") {
    return "transfer-failed";
  }
  return undefined;
}

function holdStillActive(booking: BookingRow, nowSeconds: number): boolean {
  if (booking.declinedAt !== null || booking.holdReleasedAt !== null || booking.escrowState !== null) return false;
  if (booking.holdExpiresAt !== null && booking.holdExpiresAt < nowSeconds) return false;
  return true;
}

function holdStillExtendable(booking: BookingRow, nowSeconds: number): boolean {
  if (!holdStillActive(booking, nowSeconds)) return false;
  const openedAt = Math.floor(booking.createdAt / 1000);
  return nowSeconds < openedAt + MAX_HOLD_EXTENSION_SECONDS;
}

async function extendPendingHold(db: Db, booking: BookingRow, nowSeconds: number): Promise<void> {
  if (!holdStillExtendable(booking, nowSeconds)) return;
  const cap = Math.floor(booking.createdAt / 1000) + MAX_HOLD_EXTENSION_SECONDS;
  const nextExpiry = Math.min(nowSeconds + HOLD_DURATION_SECONDS, cap);
  if (booking.holdExpiresAt === null || nextExpiry > booking.holdExpiresAt) {
    await extendHoldExpiresAt(db, booking.id, nextExpiry);
  }
}

async function applyDepositStatus(
  db: Db,
  booking: BookingRow,
  status: string,
  nowMs: number,
  tx?: Pick<
    Sep6Transaction,
    "moreInfoUrl" | "expiresAt" | "amountIn" | "amountOut" | "amountFee" | "amountInAsset" | "amountOutAsset" | "amountFeeAsset"
  >,
): Promise<void> {
  const nowSeconds = Math.floor(nowMs / 1000);
  const previous = booking.anchorDepositStatus;
  const expiresAt = tx?.expiresAt ? Math.floor(Date.parse(tx.expiresAt) / 1000) : booking.anchorDepositExpiresAt;
  const stored = await setAnchorDeposit(db, booking.id, {
    id: booking.anchorDepositId as string,
    status,
    moreInfoUrl: tx?.moreInfoUrl ?? booking.anchorDepositMoreInfoUrl,
    bankDetailsJson: booking.anchorDepositBankDetails,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : booking.anchorDepositExpiresAt,
    // Every recorded figure is carried over: the snapshot replaces them all.
    amountIn: tx?.amountIn ?? booking.anchorDepositAmountIn,
    amountOut: tx?.amountOut ?? booking.anchorDepositAmountOut,
    amountFee: tx?.amountFee ?? booking.anchorDepositAmountFee,
    amountInAsset: tx?.amountInAsset ?? booking.anchorDepositAmountInAsset,
    amountOutAsset: tx?.amountOutAsset ?? booking.anchorDepositAmountOutAsset,
    amountFeeAsset: tx?.amountFeeAsset ?? booking.anchorDepositAmountFeeAsset,
    updatedAt: nowSeconds,
  });
  if (!stored) return;
  if (previous !== status) {
    await recordAnchorStatusTransition(db, "deposit", booking.id, previous, status, nowSeconds);
  }
  await setDepositNeedsReauth(db, booking.id, false);

  const fresh = (await getBookingById(db, booking.id)) ?? booking;
  if (status === "completed") {
    if (previous !== "completed") {
      const profile = await getProviderProfileById(db, fresh.providerProfileId);
      if (profile) {
        await recordEscrowEventForBothParties(
          db,
          fresh.id,
          fresh.clientWalletAddress,
          profile.walletAddress,
          "deposit-received",
          nowSeconds,
        );
      }
    }
    // Funds arrived while the hold is still the client's. Give them the
    // normal lock window. A hold that already lapsed is left alone so a
    // resold slot is not taken back.
    if (holdStillActive(fresh, nowSeconds)) {
      const nextExpiry = nowSeconds + HOLD_DURATION_SECONDS;
      if (fresh.holdExpiresAt === null || nextExpiry > fresh.holdExpiresAt) {
        await extendHoldExpiresAt(db, fresh.id, nextExpiry);
      }
    }
    return;
  }

  const reason = releaseReason(status);
  if (reason) {
    await releaseHoldWithReason(db, fresh.id, nowSeconds, reason);
    return;
  }

  // Unknown statuses stay open: the mapping does not treat them as final,
  // so the hold follows the same pending-transfer cap.
  if (!FINAL_DEPOSIT.has(status)) {
    await extendPendingHold(db, fresh, nowSeconds);
  }
}

async function applyCashOutStatus(db: Db, row: CashOutRow, anchorStatus: string, nowSeconds: number, message?: string): Promise<void> {
  let status = row.status;
  if (anchorStatus === "completed") status = "paid_out";
  else if (releaseReason(anchorStatus)) status = row.paymentTxHash ? "sent" : "failed";
  else status = row.paymentTxHash ? "sent" : "waiting";

  // Same write and audit entry as the cash-out view's own refresh.
  auditedTransaction(db, (tx) => {
    updateCashOutSync(tx, row.id, {
      anchorStatus,
      status,
      reason: status === "failed" ? (message ?? "The payout did not go through.") : null,
      moreInfoUrl: row.moreInfoUrl,
      updatedAt: nowSeconds,
    });
    if (status !== row.status && (status === "paid_out" || status === "failed")) {
      appendAuditEntrySync(tx, {
        actorWallet: null,
        role: "system",
        action: `cash-out.${status}`,
        target: { type: "cash-out", id: row.id },
        txHash: row.paymentTxHash ?? undefined,
        detail: { amount: row.amount },
      });
    }
  });
  if (row.anchorStatus !== anchorStatus) {
    await recordAnchorStatusTransition(db, "cash-out", row.id, row.anchorStatus, anchorStatus, nowSeconds);
  }
  await setCashOutNeedsReauth(db, row.id, false);
}

export async function pollAnchorTransfersOnce(db: Db, deps: AnchorPollDeps = {}): Promise<{ calls: number }> {
  const nowMs = deps.now?.() ?? Date.now();
  let calls = 0;
  const cap = deps.callCap ?? ANCHOR_POLL_CALL_CAP;
  const deposits = await listOpenAnchorDeposits(db);
  for (const booking of deposits) {
    if (calls >= cap) break;
    if (!due(booking.anchorDepositUpdatedAt, booking.createdAt, nowMs)) continue;
    const token = await getFreshAnchorJwt(db, booking.clientWalletAddress, { now: () => nowMs });
    if (!token) {
      await setDepositNeedsReauth(db, booking.id, true);
      await extendPendingHold(db, booking, Math.floor(nowMs / 1000));
      continue;
    }
    calls += 1;
    try {
      const tx =
        booking.anchorDepositRail === "sep24"
          ? await fetchSep24Transaction(booking.anchorDepositId as string, token, { fetchImpl: deps.fetchImpl })
          : await fetchSep6Transaction(booking.anchorDepositId as string, token, { fetchImpl: deps.fetchImpl });
      await applyDepositStatus(db, booking, tx.status, nowMs, tx);
    } catch {
      // Anchor unreachable: keep the last stored status. While the
      // transfer is still open and the extension cap has not been
      // reached, keep the slot held so a short outage does not resell it.
      await extendPendingHold(db, booking, Math.floor(nowMs / 1000));
    }
  }

  const cashOuts = await listOpenCashOuts(db);
  for (const row of cashOuts) {
    if (calls >= cap) break;
    if (!due(row.updatedAt, row.createdAt * 1000, nowMs)) continue;
    const token = await getFreshAnchorJwt(db, row.providerWalletAddress, { now: () => nowMs });
    if (!token) {
      await setCashOutNeedsReauth(db, row.id, true);
      continue;
    }
    calls += 1;
    try {
      const tx = await fetchSep6Transaction(row.anchorTransactionId, token, { fetchImpl: deps.fetchImpl });
      await applyCashOutStatus(db, row, tx.status, Math.floor(nowMs / 1000), tx.message);
    } catch {
      // Leave the last stored cash-out status in place.
    }
  }
  return { calls };
}

export async function refreshDepositFromAnchor(
  db: Db,
  booking: BookingRow,
  token: string,
  deps: AnchorPollDeps = {},
): Promise<void> {
  const nowMs = deps.now?.() ?? Date.now();
  const tx = await fetchSep6Transaction(booking.anchorDepositId as string, token, { fetchImpl: deps.fetchImpl });
  await applyDepositStatus(db, booking, tx.status, nowMs, tx);
}
