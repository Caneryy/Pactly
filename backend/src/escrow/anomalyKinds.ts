/**
 * Issue #248: every branch of the reconciler that returns `"anomaly"`, named
 * once here so the stored row (and the admin list) can tell kinds apart.
 */
export const ESCROW_ANOMALY_KINDS = [
  /** The read-model row does not match the booking it was requested for. */
  "row-mismatch",
  /** `lastLedgerSeq` is not an integer. */
  "invalid-ledger-seq",
  /** `balance` is not a valid decimal amount. */
  "invalid-balance",
  /** The chain shows a resolved dispute but Pactly recorded no decision. */
  "resolved-without-decision",
  /** A row came back for a contract id Pactly never asked for. */
  "unrequested-contract",
  /** Evaluating the row threw unexpectedly. */
  "evaluation-error",
  /** Issue #246: funding confirmed for a booking whose slot someone else holds. */
  "slot-conflict",
] as const;

export type EscrowAnomalyKind = (typeof ESCROW_ANOMALY_KINDS)[number];
