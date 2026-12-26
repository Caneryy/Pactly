/**
 * Issue #280: admin operations -- bookings needing attention grouped by
 * cause, their stored-row timelines, and safe repair actions. No action here
 * moves funds or builds a transaction for a user.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ListEscrowsParams, ListEscrowsResponse } from "@trustless-work/escrow-js";

import { config } from "../config.js";
import type { Db } from "../db/client.js";
import {
  availabilitySlots,
  bookings,
  escrowProcessedEvents,
  providerProfiles,
  reconcilerAnomalies,
} from "../db/schema.js";
import { listConflictingSlotBookings } from "../db/bookings.js";
import { insertAdminDecisionAuditSync } from "../db/adminDecisionAudit.js";
import { acknowledgeReconcilerAnomaly } from "../db/reconcilerAnomalies.js";
import { insertStreamEventSync } from "../db/streamEvents.js";
import { notifyStreamSubscribers } from "../http/stream.js";
import { cancelBookingNotificationsSync } from "../notifications/bookingHooks.js";
import { runReconcilerOnce } from "../escrow/trustless-work/reconciler.js";
import { listJobStatuses } from "../observability/jobs.js";

export const OPERATIONS_CAUSES = [
  "unconfirmed_submission",
  "open_anomaly",
  "stale_reconciliation",
  "completed_transfer_no_lock",
  "slot_conflict",
] as const;
export type OperationsCause = (typeof OPERATIONS_CAUSES)[number];

export interface OperationTimelineEvent {
  type:
    | "hold_created"
    | "anchor_transfer"
    | "transaction"
    | "reconciled_transition"
    | "anomaly";
  at: number | null;
  label: string;
  txHash?: string | null;
  contractId?: string | null;
  lifecycleAction?: string | null;
  ledgerSeq?: string | null;
  state?: string | null;
}

export interface OperationsBookingEntry {
  bookingId: string;
  causes: OperationsCause[];
  shop: { id: string; displayName: string } | null;
  providerProfileId: string;
  clientWalletAddress: string;
  escrowState: string | null;
  balanceState: string;
  contractId: string | null;
  slotStartsAt: number | null;
  holdExpiresAt: number | null;
  lastReconciledAt: number | null;
  deploySubmittedAt: number | null;
  anchorStatus: string | null;
  anomalyId?: string;
  reason?: string;
  timeline: OperationTimelineEvent[];
}

export interface OperationsGroup {
  cause: OperationsCause;
  total: number;
  entries: OperationsBookingEntry[];
}

export interface AdminOperationsView {
  groups: OperationsGroup[];
  total: number;
  page: number;
  pageSize: number;
  thresholds: { unconfirmedSubmissionSeconds: number; staleReconcileSeconds: number };
  jobs: ReturnType<typeof listJobStatuses>;
  feePayer: { address: string | null; balance: string | null };
}

export interface BuildAdminOperationsOptions {
  now?: number;
  unconfirmedSubmissionSeconds?: number;
  staleReconcileSeconds?: number;
  cause?: OperationsCause;
  /** Provider profile id or shop display name. */
  shop?: string;
  page?: number;
  limit?: number;
}

function parseTime(value: number | null | undefined): number | null {
  return value ?? null;
}

function timelineFor(
  booking: typeof bookings.$inferSelect,
  slotStartsAt: number | null,
  transitions: Array<typeof escrowProcessedEvents.$inferSelect>,
  anomalies: Array<typeof reconcilerAnomalies.$inferSelect>,
): OperationTimelineEvent[] {
  const events: OperationTimelineEvent[] = [];
  events.push({
    type: "hold_created",
    at: Math.floor(booking.createdAt / 1000),
    label: "Hold created",
    state: booking.escrowState ?? "held",
  });
  if (slotStartsAt !== null) {
    events.push({
      type: "hold_created",
      at: slotStartsAt,
      label: "Appointment slot",
      state: booking.holdExpiresAt !== null ? "slot_booked" : null,
    });
  }
  if (booking.anchorDepositId) {
    events.push({
      type: "anchor_transfer",
      at: booking.anchorDepositUpdatedAt,
      label: `Anchor transfer (${booking.anchorDepositStatus ?? "unknown"})`,
      state: booking.anchorDepositStatus ?? null,
    });
  }
  const transactions: Array<[string, string | null, number | null]> = [
    ["deploy", booking.escrowDeployTxHash, booking.deploySubmittedAt],
    ["fund", booking.escrowFundTxHash, null],
    ["complete", booking.escrowCompleteTxHash, booking.escrowCompleteSubmittedAt],
    ["approve", booking.escrowApproveTxHash, booking.escrowApproveSubmittedAt],
    ["release", booking.escrowReleaseTxHash, booking.escrowReleaseSubmittedAt],
    ["dispute", booking.escrowDisputeTxHash, booking.escrowDisputeSubmittedAt],
    ["resolve", booking.escrowResolveTxHash, booking.escrowResolveSubmittedAt],
  ];
  for (const [action, txHash, submittedAt] of transactions) {
    if (!txHash) continue;
    events.push({
      type: "transaction",
      at: submittedAt,
      label: `${action} transaction ${submittedAt !== null ? "submitted" : "built"}`,
      txHash,
      contractId: booking.escrowContractId,
      lifecycleAction: action,
    });
  }
  for (const transition of transitions) {
    events.push({
      type: "reconciled_transition",
      at: Math.floor(transition.processedAt / 1000),
      label: `Reconciled: ${transition.lifecycleAction}`,
      contractId: transition.contractId,
      lifecycleAction: transition.lifecycleAction,
      ledgerSeq: transition.ledgerSeq,
    });
  }
  for (const anomaly of anomalies) {
    events.push({
      type: "anomaly",
      at: Math.floor(anomaly.createdAt / 1000),
      label: `Anomaly: ${anomaly.reason}`,
      contractId: anomaly.contractId,
      ledgerSeq: anomaly.ledgerSeq,
      state: anomaly.status,
    });
  }
  events.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return events;
}

export async function buildAdminOperations(
  db: Db,
  options: BuildAdminOperationsOptions = {},
): Promise<AdminOperationsView> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const unconfirmedThreshold = options.unconfirmedSubmissionSeconds ?? 3600;
  const staleThreshold = options.staleReconcileSeconds ?? 3600;
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.limit ?? 25)));

  const allBookings = await db.select().from(bookings);
  const bookingById = new Map(allBookings.map((row) => [row.id, row]));
  const profileIds = [...new Set(allBookings.map((row) => row.providerProfileId))];
  const profiles = profileIds.length === 0
    ? []
    : await db.select().from(providerProfiles).where(inArray(providerProfiles.id, profileIds));
  const profileById = new Map(profiles.map((row) => [row.id, row]));
  const slotIds = [...new Set(allBookings.map((row) => row.slotId).filter((id): id is string => Boolean(id)))];
  const slots = slotIds.length === 0
    ? []
    : await db.select().from(availabilitySlots).where(inArray(availabilitySlots.id, slotIds));
  const slotById = new Map(slots.map((row) => [row.id, row.startsAt]));

  const anomalies = await db.select().from(reconcilerAnomalies).where(eq(reconcilerAnomalies.status, "open"));
  const transitions = await db
    .select()
    .from(escrowProcessedEvents)
    .where(inArray(escrowProcessedEvents.bookingId, allBookings.map((row) => row.id).concat("__none__")));
  const transitionsByBooking = new Map<string, Array<typeof escrowProcessedEvents.$inferSelect>>();
  for (const transition of transitions) {
    const list = transitionsByBooking.get(transition.bookingId) ?? [];
    list.push(transition);
    transitionsByBooking.set(transition.bookingId, list);
  }
  const anomaliesByBooking = new Map<string, Array<typeof reconcilerAnomalies.$inferSelect>>();
  for (const anomaly of anomalies) {
    const list = anomaliesByBooking.get(anomaly.bookingId) ?? [];
    list.push(anomaly);
    anomaliesByBooking.set(anomaly.bookingId, list);
  }

  const causeByBooking = new Map<string, Set<OperationsCause>>();
  const addCause = (bookingId: string, cause: OperationsCause): void => {
    if (!bookingById.has(bookingId)) return;
    const set = causeByBooking.get(bookingId) ?? new Set<OperationsCause>();
    set.add(cause);
    causeByBooking.set(bookingId, set);
  };

  for (const booking of allBookings) {
    if (
      booking.deploySubmittedAt !== null &&
      booking.escrowState === null &&
      now - booking.deploySubmittedAt >= unconfirmedThreshold
    ) {
      addCause(booking.id, "unconfirmed_submission");
    }
    const terminal = booking.escrowState === "released" || booking.escrowState === "refunded";
    if (
      booking.escrowContractId !== null &&
      !terminal &&
      (booking.escrowReconciledAt === null || now - booking.escrowReconciledAt >= staleThreshold)
    ) {
      addCause(booking.id, "stale_reconciliation");
    }
    if (booking.escrowState === null && booking.anchorDepositStatus === "completed") {
      addCause(booking.id, "completed_transfer_no_lock");
    }
  }
  for (const anomaly of anomalies) {
    addCause(anomaly.bookingId, "open_anomaly");
  }
  for (const pair of listConflictingSlotBookings(db, now)) {
    addCause(pair.bookingIdA, "slot_conflict");
    addCause(pair.bookingIdB, "slot_conflict");
  }

  let shopFilter = options.shop?.trim() || undefined;
  const entriesByBooking = new Map<string, OperationsBookingEntry>();
  for (const [bookingId, causes] of causeByBooking) {
    const booking = bookingById.get(bookingId);
    if (!booking) continue;
    const profile = profileById.get(booking.providerProfileId);
    if (shopFilter && booking.providerProfileId !== shopFilter && profile?.displayName !== shopFilter) {
      continue;
    }
    const anomalyList = anomaliesByBooking.get(bookingId) ?? [];
    entriesByBooking.set(bookingId, {
      bookingId,
      causes: [...causes],
      shop: profile ? { id: profile.id, displayName: profile.displayName } : null,
      providerProfileId: booking.providerProfileId,
      clientWalletAddress: booking.clientWalletAddress,
      escrowState: booking.escrowState,
      balanceState: booking.balanceState,
      contractId: booking.escrowContractId,
      slotStartsAt: booking.slotId ? slotById.get(booking.slotId) ?? null : null,
      holdExpiresAt: booking.holdExpiresAt,
      lastReconciledAt: booking.escrowReconciledAt,
      deploySubmittedAt: booking.deploySubmittedAt,
      anchorStatus: booking.anchorDepositStatus,
      ...(anomalyList[0] ? { anomalyId: anomalyList[0].id, reason: anomalyList[0].reason } : {}),
      timeline: timelineFor(
        booking,
        booking.slotId ? slotById.get(booking.slotId) ?? null : null,
        transitionsByBooking.get(bookingId) ?? [],
        anomalyList,
      ),
    });
  }
  void parseTime;

  const causesToShow = options.cause ? [options.cause] : [...OPERATIONS_CAUSES];
  const groups: OperationsGroup[] = causesToShow.map((cause) => {
    const entries = [...entriesByBooking.values()].filter((entry) => entry.causes.includes(cause));
    entries.sort((a, b) => (b.lastReconciledAt ?? 0) - (a.lastReconciledAt ?? 0));
    const total = entries.length;
    const start = (page - 1) * pageSize;
    return { cause, total, entries: entries.slice(start, start + pageSize) };
  });
  const total = groups.reduce((sum, group) => sum + group.total, 0);

  return {
    groups,
    total,
    page,
    pageSize,
    thresholds: {
      unconfirmedSubmissionSeconds: unconfirmedThreshold,
      staleReconcileSeconds: staleThreshold,
    },
    jobs: listJobStatuses(db),
    feePayer: {
      address: config.trustlessWorkPlatformAddress || null,
      balance: null,
    },
  };
}

export interface AdminActionDeps {
  listEscrows?: (params: ListEscrowsParams) => Promise<ListEscrowsResponse>;
  platformAddress?: string;
  now?: number;
  reason?: string;
}

export async function adminReconcileBooking(
  db: Db,
  bookingId: string,
  adminWallet: string,
  deps: AdminActionDeps = {},
): Promise<{ applied: number; duplicates: number; anomalies: number; skipped: number }> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) {
    throw new Error("BOOKING_NOT_FOUND");
  }
  if (!deps.listEscrows) {
    throw new Error("RECONCILE_UNAVAILABLE");
  }
  const result = await runReconcilerOnce({
    db,
    bookingId,
    now,
    listEscrows: deps.listEscrows,
    platformAddress: deps.platformAddress ?? config.trustlessWorkPlatformAddress,
  });
  insertAdminDecisionAuditSync(db, {
    adminWallet,
    action: "reconcile-booking",
    targetId: bookingId,
    reason: deps.reason ?? "admin reconcile",
    decidedAt: Date.now(),
  });
  return result;
}

export async function adminRecheckSubmission(
  db: Db,
  bookingId: string,
  adminWallet: string,
  deps: AdminActionDeps = {},
): Promise<{ applied: number; duplicates: number; anomalies: number; skipped: number }> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) {
    throw new Error("BOOKING_NOT_FOUND");
  }
  if (!deps.listEscrows) {
    throw new Error("RECONCILE_UNAVAILABLE");
  }
  const result = await runReconcilerOnce({
    db,
    bookingId,
    now,
    listEscrows: deps.listEscrows,
    platformAddress: deps.platformAddress ?? config.trustlessWorkPlatformAddress,
  });
  insertAdminDecisionAuditSync(db, {
    adminWallet,
    action: "recheck-submission",
    targetId: bookingId,
    reason: deps.reason ?? "admin re-check submission",
    decidedAt: Date.now(),
  });
  return result;
}

/** Releases an unpaid hold that can no longer complete. Never touches a
 * booking whose escrow state is already set. */
export async function adminReleaseHold(
  db: Db,
  bookingId: string,
  adminWallet: string,
  deps: AdminActionDeps = {},
): Promise<boolean> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) {
    throw new Error("BOOKING_NOT_FOUND");
  }
  // A hold whose deploy was submitted or whose fund is in flight may still
  // lock a deposit on chain: only a hold with nothing submitted is released.
  if (booking.escrowState !== null || booking.deploySubmittedAt !== null || booking.escrowFundTxHash !== null) {
    return false;
  }
  const updated = db.transaction((tx) => {
    const result = tx
      .update(bookings)
      .set({ holdExpiresAt: now - 1 })
      .where(
        and(
          eq(bookings.id, bookingId),
          isNull(bookings.escrowState),
          isNull(bookings.deploySubmittedAt),
          isNull(bookings.escrowFundTxHash),
        ),
      )
      .run();
    if (result.changes > 0) {
      insertStreamEventSync(tx, bookingId, "hold_released", { holdState: "released_by_admin" });
      cancelBookingNotificationsSync(tx, bookingId);
      insertAdminDecisionAuditSync(tx, {
        adminWallet,
        action: "release-hold",
        targetId: bookingId,
        reason: deps.reason ?? "admin released hold",
        decidedAt: Date.now(),
      });
    }
    return result.changes > 0;
  });
  if (updated) notifyStreamSubscribers(bookingId);
  return updated;
}

export async function adminAcknowledgeAnomaly(
  db: Db,
  anomalyId: string,
  adminWallet: string,
  note: string,
  now = Math.floor(Date.now() / 1000),
): Promise<ReturnType<typeof acknowledgeReconcilerAnomaly>> {
  const anomaly = (await db.select().from(reconcilerAnomalies).where(eq(reconcilerAnomalies.id, anomalyId)).limit(1))[0];
  if (!anomaly) return undefined;
  const updated = await acknowledgeReconcilerAnomaly(db, anomalyId, adminWallet, note, now);
  if (updated) {
    insertAdminDecisionAuditSync(db, {
      adminWallet,
      action: "acknowledge-anomaly",
      targetId: anomalyId,
      reason: note,
      decidedAt: Date.now(),
    });
  }
  return updated;
}
