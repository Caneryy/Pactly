/**
 * Issue #270: the pure signing pipeline every money action runs through --
 * assertion (passkey confirmation) -> build -> sign -> submit -> confirm --
 * with explicit stages, classified failures, and one recovery per failure
 * class. No React: call sites own the UI and wire their routes/wallet into
 * the callbacks; this module owns the sequencing and the failure semantics
 * that used to be re-derived (differently) in every screen.
 *
 * Two invariants the screens must never break, enforced here:
 *
 * 1. A signed envelope is kept in memory. When submission fails in a way
 *    that leaves the envelope usable (service unavailable, session or
 *    confirmation expired), the failure result exposes `retrySubmit()`,
 *    which resubmits the *same* signed XDR -- never a re-sign, which would
 *    spend a second passkey prompt and could build a different transaction
 *    -- for as long as the envelope's time bounds allow.
 * 2. An unknown outcome is never blindly resubmitted. If the connection
 *    drops on submit (`NETWORK`, or an ambiguous `PAYMENT_UNAVAILABLE`
 *    after signing), the transaction may already have landed, so the
 *    pipeline goes to the status check instead: applied -> done,
 *    not-applied/unknown -> a `connection-lost-unknown-outcome` failure
 *    whose only recovery is wait-and-check-status (`checkStatus()` when a
 *    status check was supplied). No `retrySubmit` is offered for it.
 */
import { ApiError } from "../api/client.js";

/** Stages that do work. A failure always names the one it happened in. */
export type PipelineActiveStage =
  | "awaiting-confirmation"
  | "building"
  | "signing"
  | "submitting"
  | "confirming";

/** Everything `onStage` can report, in the order a run visits them. */
export type PipelineStage =
  | PipelineActiveStage
  | "done"
  | { kind: "failure"; stage: PipelineActiveStage; failure: PipelineFailure };

export type PipelineFailureClass =
  | "prompt-cancelled"
  | "confirmation-expired"
  | "session-expired"
  | "transaction-expired"
  | "network-rejected"
  | "service-unavailable"
  | "connection-lost-unknown-outcome";

/** The one recovery a failure class allows -- what the UI may offer next. */
export type PipelineRecovery =
  | "retry-same-stage"
  | "rebuild"
  | "sign-in-again"
  | "wait-and-check-status";

export const RECOVERY_BY_FAILURE_CLASS: Record<PipelineFailureClass, PipelineRecovery> = {
  // Nothing was sent and the unsigned transaction is still good: the user
  // can simply be asked again.
  "prompt-cancelled": "retry-same-stage",
  // A fresh passkey confirmation is all that is missing; no envelope has
  // been spent, so re-confirming resumes the same attempt.
  "confirmation-expired": "retry-same-stage",
  "session-expired": "sign-in-again",
  // The envelope can never land now; only a freshly built one can.
  "transaction-expired": "rebuild",
  // The network said no to this exact envelope; resubmitting it would be
  // rejected again, so the next attempt must be built fresh.
  "network-rejected": "rebuild",
  // Transient: retrying the same stage (for submit, the same signed
  // envelope via `retrySubmit`) is safe.
  "service-unavailable": "retry-same-stage",
  // It may already have landed. Checking status is the only safe move.
  "connection-lost-unknown-outcome": "wait-and-check-status",
};

export interface PipelineFailure {
  failureClass: PipelineFailureClass;
  /** The stage the failure happened in. */
  stage: PipelineActiveStage;
  recovery: PipelineRecovery;
  /** User-facing copy from {@link FAILURE_MESSAGES}, action filled in. */
  message: string;
  /** Why the network/server rejected it, for `network-rejected`. */
  reason?: string;
  /** Backend error code, when the failure came from an `ApiError`. */
  code?: string;
  /** HTTP status, when the failure came from an `ApiError` (0 = NETWORK). */
  status?: number;
  /** The original thrown value, for logging -- never shown raw. */
  cause: unknown;
}

/**
 * The one message table, keyed by failure class. `{action}` is the action
 * label the caller passed (e.g. "Release deposit"); `{reason}` is filled
 * from the failure for `network-rejected`. Screens must not invent their
 * own wording for these classes -- {@link describePipelineFailure} is the
 * only way failure copy is produced.
 */
export const FAILURE_MESSAGES: Record<PipelineFailureClass, string> = {
  "prompt-cancelled":
    "{action}: you didn't sign, so nothing changed. Try again whenever you're ready.",
  "confirmation-expired":
    "{action}: your passkey confirmation expired. Confirm again to continue -- nothing was sent.",
  "session-expired": "{action}: your session ended. Sign in again to continue.",
  "transaction-expired":
    "{action}: that transaction expired before it could be sent. Start again to build a fresh one -- nothing was sent.",
  "network-rejected": "{action} didn't go through: {reason} Nothing was applied -- you can start again.",
  "service-unavailable":
    "{action}: that service is unavailable right now -- try again shortly. Nothing changed yet.",
  "connection-lost-unknown-outcome":
    "{action}: the connection dropped after sending, so we don't know yet whether it went through. Don't try again yet -- check its status first.",
};

/** Fill the message table for one failure. Accepts a bare class too. */
export function describePipelineFailure(
  action: string,
  failure: PipelineFailure | PipelineFailureClass,
): string {
  const failureClass = typeof failure === "string" ? failure : failure.failureClass;
  const reason =
    typeof failure === "string" ? undefined : failure.reason;
  return FAILURE_MESSAGES[failureClass]
    .replace("{action}", action)
    .replace("{reason}", reason ?? "the network rejected that transaction.");
}

/** What `build` may return. A null/undefined/empty XDR is nothing-to-sign. */
export interface BuiltTransaction {
  unsignedXdr?: string | null;
  /** Alias some build routes use. */
  xdr?: string | null;
  /** Stellar time-bounds maxTime, unix seconds. 0/absent = no bound. */
  maxTime?: number;
  /** Envelope expiry as ms since epoch; wins over `maxTime`. */
  envelopeExpiresAtMs?: number;
}

/**
 * What the confirm/status-check callback reports. Resolving with nothing
 * means "confirmed applied" (a poll-until-final check); the string/object
 * forms let a status read distinguish applied from not-applied/unknown.
 */
export type StatusCheckResult =
  | void
  | boolean
  | "applied"
  | "not-applied"
  | "unknown"
  | { status: "applied" | "not-applied" | "unknown" };

export interface TxPipelineOptions<TSubmit = unknown> {
  /** Display label for messages, e.g. "Release deposit". */
  action: string;
  /**
   * The assertion scope: runs the passkey confirmation for a money action
   * and returns its token (or undefined when this action needs none). The
   * token is handed to `build`, whose route requires it -- so this runs
   * first, in the `awaiting-confirmation` stage. Omit entirely for actions
   * with no confirmation; the stage is then skipped.
   */
  assertionScope?: () => Promise<string | undefined>;
  /** Build the unsigned transaction. Null/undefined/empty XDR = done. */
  build: (
    assertionToken?: string,
  ) => Promise<BuiltTransaction | string | null | undefined>;
  /** Sign the unsigned XDR, returning the signed XDR. Receives the
   * assertion token from `assertionScope` (undefined when none ran) so
   * signing routes that require the same fresh confirmation as `build`
   * can present it instead of prompting again. */
  sign: (unsignedXdr: string, assertionToken?: string) => Promise<string>;
  /**
   * Submit the signed XDR. Closures should read the *current* session, so
   * a `retrySubmit()` after signing in again uses the fresh one.
   */
  submit: (signedXdr: string) => Promise<TSubmit>;
  /**
   * Optional confirm/status check. After a successful submit it runs in
   * the `confirming` stage; after an unknown-outcome submit it is the
   * status check that decides done vs wait-and-check. `submitResult` is
   * undefined in the second case (the submit never answered).
   */
  confirm?: (signedXdr: string, submitResult?: TSubmit) => Promise<StatusCheckResult>;
  onStage?: (stage: PipelineStage) => void;
  /** Clock injection, ms since epoch. Defaults to `Date.now`. */
  now?: () => number;
  /** Envelope expiry (ms epoch) when `build` does not report one. */
  envelopeExpiresAtMs?: number;
  /** Envelope maxTime (unix seconds) when `build` does not report one. */
  maxTime?: number;
}

export type PipelineResult<TSubmit = unknown> =
  | {
      status: "done";
      action: string;
      /** True when build returned nothing to sign; no prompt was spent. */
      nothingToSign: boolean;
      signedXdr?: string;
      submitResult?: TSubmit;
      /** True when an unknown-outcome submit was resolved by status check. */
      recoveredViaStatusCheck?: boolean;
      retrySubmit?: undefined;
      checkStatus?: undefined;
    }
  | {
      status: "failed";
      action: string;
      failure: PipelineFailure;
      /** The kept signed envelope, once signing succeeded. */
      signedXdr?: string;
      /**
       * Resubmit the same signed XDR without re-signing. Present only
       * while that is safe (never for an unknown outcome, a rejection, or
       * an expired envelope -- an envelope that expires before the retry
       * is tapped resolves to a `transaction-expired` failure instead of
       * submitting).
       */
      retrySubmit?: () => Promise<PipelineResult<TSubmit>>;
      /**
       * Re-run the status check for an unknown outcome. Present only when
       * a `confirm` callback was supplied and the outcome is unknown.
       */
      checkStatus?: () => Promise<PipelineResult<TSubmit>>;
    };

interface ClassifiedFailure {
  failureClass: PipelineFailureClass;
  reason?: string;
  code?: string;
  status?: number;
}

const CONFIRMATION_EXPIRED_CODES = new Set([
  "ASSERTION_REQUIRED",
  "ASSERTION_STALE",
  "ASSERTION_EXPIRED",
  "CONFIRMATION_EXPIRED",
]);

const SESSION_EXPIRED_CODES = new Set([
  "UNAUTHORIZED",
  "SESSION_EXPIRED",
  "TOKEN_EXPIRED",
  "AUTH_EXPIRED",
]);

const TRANSACTION_EXPIRED_CODES = new Set([
  "TX_EXPIRED",
  "TRANSACTION_EXPIRED",
  "TX_TOO_LATE",
  "tx_too_late",
  "XDR_EXPIRED",
  "ENVELOPE_EXPIRED",
]);

/**
 * Definitive rejections: this exact envelope/request was refused and
 * nothing was applied. Checked before the 502/503 rules -- several of
 * these arrive as 502s but must never be retried as-is.
 */
const NETWORK_REJECTED_CODES = new Set([
  "PAYMENT_FAILED",
  "ESCROW_REJECTED",
  "XDR_MISMATCH",
  "BOOKING_STATE",
  "ACTION_PENDING",
  "DEPOSIT_RELEASED",
  "INVALID_REASON",
  "NOTHING_TO_PAY",
  "ESCROW_PLATFORM_FEE_TOO_HIGH",
]);

const SERVICE_UNAVAILABLE_CODES = new Set([
  "ESCROW_UNAVAILABLE",
  "ANCHOR_UNAVAILABLE",
  "QUOTE_UNAVAILABLE",
  "WALLET_CHECK_UNAVAILABLE",
  "ACCOUNT_FUNDING",
  "SERVICE_UNAVAILABLE",
]);

/** Passkey-prompt cancellations, by error name (wallet + WebAuthn). */
const PROMPT_CANCELLED_NAMES = new Set([
  "SignInCancelledError",
  "NotAllowedError",
  "AbortError",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** An `ApiError`, or anything shaped like one (fakes, other realms). */
function asApiError(error: unknown): { code: string; status: number; message: string; details?: Record<string, unknown> } | undefined {
  if (error instanceof ApiError) {
    return error;
  }
  if (
    isRecord(error) &&
    typeof error.code === "string" &&
    typeof error.status === "number" &&
    typeof error.message === "string"
  ) {
    return {
      code: error.code,
      status: error.status,
      message: error.message,
      details: isRecord(error.details) ? error.details : undefined,
    };
  }
  return undefined;
}

function detailString(details: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = details?.[key];
    if (typeof value === "string" && value) {
      return value;
    }
  }
  return undefined;
}

function looksLikeConnectionLoss(message: string): boolean {
  return /failed to fetch|network|connection (dropped|lost|closed)|load failed/i.test(message);
}

function looksLikeTransactionExpired(text: string): boolean {
  return /tx_too_late|too late|time ?bounds?.*(expired|passed)|transaction.*expired|envelope.*expired/i.test(text);
}

/**
 * Classify any thrown value into a failure class for the stage it was
 * thrown in. Exported so call sites with their own catch (and tests) use
 * the same table instead of re-deriving it.
 */
export function classifyPipelineFailure(
  error: unknown,
  stage: PipelineActiveStage,
): ClassifiedFailure {
  const afterSending = stage === "submitting" || stage === "confirming";

  if (isRecord(error) && typeof error.name === "string" && PROMPT_CANCELLED_NAMES.has(error.name)) {
    return { failureClass: "prompt-cancelled" };
  }

  const apiError = asApiError(error);
  if (apiError) {
    const { code, status, message, details } = apiError;
    const base = { code, status };
    const resultCode = detailString(details, ["resultCode", "result_code", "reason", "txResultCode"]);

    if (CONFIRMATION_EXPIRED_CODES.has(code)) {
      return { ...base, failureClass: "confirmation-expired" };
    }
    // ANCHOR_AUTH_FAILED is a signature mismatch (401), not a dead session.
    if (SESSION_EXPIRED_CODES.has(code) || (status === 401 && code !== "ANCHOR_AUTH_FAILED")) {
      return { ...base, failureClass: "session-expired" };
    }
    if (
      TRANSACTION_EXPIRED_CODES.has(code) ||
      (resultCode !== undefined && TRANSACTION_EXPIRED_CODES.has(resultCode)) ||
      looksLikeTransactionExpired(`${code} ${resultCode ?? ""} ${message}`)
    ) {
      return { ...base, failureClass: "transaction-expired" };
    }
    if (code === "NETWORK" || status === 0) {
      // Before sending, a dropped connection changed nothing. After
      // sending, the transaction may have landed: outcome unknown.
      return {
        ...base,
        failureClass: afterSending ? "connection-lost-unknown-outcome" : "service-unavailable",
      };
    }
    if (code === "PAYMENT_UNAVAILABLE" && afterSending) {
      // After signing, Pactly itself could not confirm whether the payment
      // landed (see BookingActions' verifying-balance guard): ambiguous,
      // never a plain retry.
      return { ...base, failureClass: "connection-lost-unknown-outcome" };
    }
    if (NETWORK_REJECTED_CODES.has(code) || code.endsWith("_FAILED") || code.endsWith("_REJECTED")) {
      return { ...base, failureClass: "network-rejected", reason: message };
    }
    if (
      SERVICE_UNAVAILABLE_CODES.has(code) ||
      code.endsWith("_UNAVAILABLE") ||
      status === 502 ||
      status === 503 ||
      status === 504
    ) {
      return { ...base, failureClass: "service-unavailable" };
    }
    if (status >= 500) {
      // An unmapped server error after sending may have applied the
      // transaction before failing; before sending it changed nothing.
      return {
        ...base,
        failureClass: afterSending ? "connection-lost-unknown-outcome" : "service-unavailable",
      };
    }
    // Any other 4xx is a definitive refusal of this request.
    return { ...base, failureClass: "network-rejected", reason: message };
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  if (looksLikeTransactionExpired(message)) {
    return { failureClass: "transaction-expired" };
  }
  if (looksLikeConnectionLoss(message)) {
    return {
      failureClass: afterSending ? "connection-lost-unknown-outcome" : "service-unavailable",
    };
  }
  if (stage === "awaiting-confirmation" || stage === "signing") {
    // Matches the screens' existing rule: a signing/confirmation throw
    // that is not a typed API failure means the prompt did not complete.
    return { failureClass: "prompt-cancelled" };
  }
  return { failureClass: "network-rejected", reason: message || undefined };
}

function normaliseStatusCheck(result: StatusCheckResult): "applied" | "not-applied" | "unknown" {
  if (result === undefined || result === true || result === "applied") {
    return "applied";
  }
  if (result === false || result === "not-applied") {
    return "not-applied";
  }
  if (result === "unknown") {
    return "unknown";
  }
  return result.status;
}

/** Failure classes whose kept envelope may be resubmitted as-is. */
const RETRYABLE_SUBMIT_CLASSES = new Set<PipelineFailureClass>([
  "service-unavailable",
  "session-expired",
  "confirmation-expired",
  "prompt-cancelled",
]);

export async function runTxPipeline<TSubmit = unknown>(
  options: TxPipelineOptions<TSubmit>,
): Promise<PipelineResult<TSubmit>> {
  const { action, onStage } = options;
  const now = options.now ?? Date.now;

  // The kept envelope and the in-flight retry, shared by every result this
  // run (and its retries) produces.
  const kept: {
    signedXdr?: string;
    envelopeExpiresAtMs?: number;
    retryInFlight?: Promise<PipelineResult<TSubmit>>;
  } = {};

  const emit = (stage: PipelineStage) => onStage?.(stage);

  const envelopeExpired = (): boolean =>
    kept.envelopeExpiresAtMs !== undefined && now() >= kept.envelopeExpiresAtMs;

  function makeFailure(
    classified: ClassifiedFailure,
    stage: PipelineActiveStage,
    cause: unknown,
  ): PipelineFailure {
    const failure: PipelineFailure = {
      failureClass: classified.failureClass,
      stage,
      recovery: RECOVERY_BY_FAILURE_CLASS[classified.failureClass],
      message: "",
      reason: classified.reason,
      code: classified.code,
      status: classified.status,
      cause,
    };
    failure.message = describePipelineFailure(action, failure);
    return failure;
  }

  function failedResult(failure: PipelineFailure): PipelineResult<TSubmit> {
    emit({ kind: "failure", stage: failure.stage, failure });
    const canRetrySubmit =
      kept.signedXdr !== undefined &&
      failure.stage === "submitting" &&
      RETRYABLE_SUBMIT_CLASSES.has(failure.failureClass);
    const canCheckStatus =
      kept.signedXdr !== undefined &&
      options.confirm !== undefined &&
      failure.failureClass === "connection-lost-unknown-outcome";
    return {
      status: "failed",
      action,
      failure,
      signedXdr: kept.signedXdr,
      retrySubmit: canRetrySubmit ? retrySubmit : undefined,
      checkStatus: canCheckStatus ? checkStatus : undefined,
    };
  }

  function fail(error: unknown, stage: PipelineActiveStage): PipelineResult<TSubmit> {
    return failedResult(makeFailure(classifyPipelineFailure(error, stage), stage, error));
  }

  function expiredFailure(stage: PipelineActiveStage): PipelineResult<TSubmit> {
    return failedResult(makeFailure({ failureClass: "transaction-expired" }, stage, undefined));
  }

  function doneResult(extra: {
    nothingToSign?: boolean;
    submitResult?: TSubmit;
    recoveredViaStatusCheck?: boolean;
  }): PipelineResult<TSubmit> {
    emit("done");
    return {
      status: "done",
      action,
      nothingToSign: extra.nothingToSign ?? false,
      signedXdr: kept.signedXdr,
      submitResult: extra.submitResult,
      recoveredViaStatusCheck: extra.recoveredViaStatusCheck,
    };
  }

  /**
   * The status check for an unknown outcome. Applied -> done; anything
   * else (including the check itself failing) stays an unknown-outcome
   * failure with wait-and-check-status -- never a resubmission.
   */
  async function resolveUnknownOutcome(
    cause: unknown,
    originStage: PipelineActiveStage,
  ): Promise<PipelineResult<TSubmit>> {
    if (!options.confirm || kept.signedXdr === undefined) {
      return failedResult(
        makeFailure({ failureClass: "connection-lost-unknown-outcome" }, originStage, cause),
      );
    }
    emit("confirming");
    let status: "applied" | "not-applied" | "unknown";
    try {
      status = normaliseStatusCheck(await options.confirm(kept.signedXdr, undefined));
    } catch {
      status = "unknown";
    }
    if (status === "applied") {
      return doneResult({ recoveredViaStatusCheck: true });
    }
    return failedResult(
      makeFailure({ failureClass: "connection-lost-unknown-outcome" }, originStage, cause),
    );
  }

  function checkStatus(): Promise<PipelineResult<TSubmit>> {
    return resolveUnknownOutcome(undefined, "submitting");
  }

  async function submitKeptEnvelope(): Promise<PipelineResult<TSubmit>> {
    emit("submitting");
    if (envelopeExpired()) {
      return expiredFailure("submitting");
    }
    let submitResult: TSubmit;
    try {
      submitResult = await options.submit(kept.signedXdr!);
    } catch (error) {
      const classified = classifyPipelineFailure(error, "submitting");
      if (classified.failureClass === "connection-lost-unknown-outcome") {
        return resolveUnknownOutcome(error, "submitting");
      }
      return failedResult(makeFailure(classified, "submitting", error));
    }

    if (!options.confirm) {
      return doneResult({ submitResult });
    }
    emit("confirming");
    let status: "applied" | "not-applied" | "unknown";
    try {
      status = normaliseStatusCheck(await options.confirm(kept.signedXdr!, submitResult));
    } catch (error) {
      const classified = classifyPipelineFailure(error, "confirming");
      if (classified.failureClass === "connection-lost-unknown-outcome") {
        // Submitted, then the connection dropped while confirming: the
        // status check is the only safe next step, not a resubmission.
        return failedResult(makeFailure(classified, "confirming", error));
      }
      return failedResult(makeFailure(classified, "confirming", error));
    }
    if (status === "applied") {
      return doneResult({ submitResult });
    }
    if (status === "unknown") {
      return failedResult(
        makeFailure({ failureClass: "connection-lost-unknown-outcome" }, "confirming", undefined),
      );
    }
    return failedResult(
      makeFailure(
        {
          failureClass: "network-rejected",
          reason: "the transaction was not applied.",
        },
        "confirming",
        undefined,
      ),
    );
  }

  function retrySubmit(): Promise<PipelineResult<TSubmit>> {
    // A double-tap must not fire two submissions of the kept envelope.
    kept.retryInFlight ??= submitKeptEnvelope().finally(() => {
      kept.retryInFlight = undefined;
    });
    return kept.retryInFlight;
  }

  let assertionToken: string | undefined;
  if (options.assertionScope) {
    emit("awaiting-confirmation");
    try {
      assertionToken = await options.assertionScope();
    } catch (error) {
      return fail(error, "awaiting-confirmation");
    }
  }

  emit("building");
  let built: BuiltTransaction | string | null | undefined;
  try {
    built = await options.build(assertionToken);
  } catch (error) {
    return fail(error, "building");
  }

  const unsignedXdr =
    typeof built === "string" ? built : (built?.unsignedXdr ?? built?.xdr ?? undefined);
  if (!unsignedXdr) {
    // Nothing to sign: already in the desired state. No prompt spent.
    return doneResult({ nothingToSign: true });
  }

  const builtExpiryMs =
    typeof built === "object" && built !== null
      ? (built.envelopeExpiresAtMs ??
        (built.maxTime !== undefined && built.maxTime > 0 ? built.maxTime * 1000 : undefined))
      : undefined;
  kept.envelopeExpiresAtMs =
    builtExpiryMs ??
    options.envelopeExpiresAtMs ??
    (options.maxTime !== undefined && options.maxTime > 0 ? options.maxTime * 1000 : undefined);

  emit("signing");
  if (envelopeExpired()) {
    return expiredFailure("signing");
  }
  try {
    kept.signedXdr = await options.sign(unsignedXdr, assertionToken);
  } catch (error) {
    return fail(error, "signing");
  }
  if (!kept.signedXdr) {
    kept.signedXdr = undefined;
    return failedResult(makeFailure({ failureClass: "prompt-cancelled" }, "signing", undefined));
  }

  return submitKeptEnvelope();
}
