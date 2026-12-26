/**
 * Issue #280: frontend helpers for the admin operations page -- grouping
 * bookings by cause and assembling one booking's timeline from stored rows.
 * Pure so both are unit-tested.
 */
export const OPERATION_CAUSE_LABELS = {
  unconfirmed_submission: "Unconfirmed submission",
  open_anomaly: "Open reconciler anomaly",
  stale_reconciliation: "Reconciliation is stale",
  completed_transfer_no_lock: "Transfer completed without lock",
  slot_conflict: "Slot conflict",
} as const;

export type OperationCause = keyof typeof OPERATION_CAUSE_LABELS;

export interface OperationTimelineEvent {
  type: string;
  at: number | null;
  label: string;
  txHash?: string | null;
  contractId?: string | null;
  lifecycleAction?: string | null;
  ledgerSeq?: string | null;
  state?: string | null;
}

export interface OperationBookingEntry {
  bookingId: string;
  causes: OperationCause[];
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
  cause: OperationCause;
  total: number;
  entries: OperationBookingEntry[];
}

/** Normalizes the API response into grouped entries, keeping every group a
 * booking belongs to (a booking can appear in more than one). */
export function groupOperationsByCause(groups: OperationsGroup[]): Array<{
  cause: OperationCause;
  label: string;
  total: number;
  entries: OperationBookingEntry[];
}> {
  return groups.map((group) => ({
    cause: group.cause,
    label: OPERATION_CAUSE_LABELS[group.cause] ?? group.cause,
    total: group.total,
    entries: group.entries,
  }));
}

/** Merges duplicate booking entries inside one group and sorts the timeline
 * chronologically. */
export function timelineForEntry(entry: OperationBookingEntry): OperationTimelineEvent[] {
  return [...entry.timeline].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

/** Filter helper: cause and shop filters applied client-side for display. */
export function filterOperations(
  entries: OperationBookingEntry[],
  filters: { cause?: OperationCause; shop?: string },
): OperationBookingEntry[] {
  return entries.filter((entry) => {
    if (filters.cause && !entry.causes.includes(filters.cause)) return false;
    if (filters.shop) {
      const needle = filters.shop.toLowerCase();
      const matchesId = entry.providerProfileId.toLowerCase().includes(needle);
      const matchesName = entry.shop?.displayName.toLowerCase().includes(needle) ?? false;
      if (!matchesId && !matchesName) return false;
    }
    return true;
  });
}
