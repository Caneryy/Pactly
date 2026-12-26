import { useEffect, useRef, useState } from "react";

import { ApiError } from "../api/client";
import {
  approveAppointment,
  buildBalancePayment,
  buildBalanceSwap,
  completeAppointment,
  listBalanceSwapAssets,
  markBalancePaidCash,
  markBookingArrived,
  openDispute,
  releaseDeposit,
  submitBalancePayment,
  submitBalanceSwap,
  submitSignedTransaction,
  withdrawDispute,
} from "../api/hooks";
import { isDisputeWindowOpen } from "../lib/serverDispute";
import { isFreeCancelOpen } from "../lib/serverCancel";
import { LOCAL_CURRENCY_UNAVAILABLE_NOTE, smallestUnitToDecimalInput } from "../lib/money";
import { assertMoneyAction, signXdr, type Session } from "../wallet";
import { signingAddressMismatch } from "../lib/walletConfirmation";
import { runTxPipeline } from "../lib/txPipeline";
import { WalletAddressConfirm } from "./WalletAddressConfirm";
import { ReceivingAddress } from "./ReceivingAddress";
import { useFormatTry } from "./TryAmount";
import type {
  ActionResponse,
  BalanceState,
  BalanceSwapAssetView,
  BalanceSwapConvertibleAssetsResponse,
  BalanceSwapQuote,
  BookingLifecycle,
  DisputeReason,
  Money,
  PendingActionKind,
  ReleaseDepositResponse,
} from "../api/types";

export interface BookingActionsProps {
  viewer: "client" | "provider";
  id: string;
  escrowState: "locked" | "released" | "refunded" | null;
  lifecycle: BookingLifecycle;
  /** Story 3.6 (review round): while set, every action hides itself in
   * favor of a plain "waiting" notice -- a signed transaction for this
   * action kind has already been relayed and is awaiting chain
   * confirmation, so building another one here would only ever create a
   * second, redundant transaction (the backend refuses it outright,
   * `409 ACTION_PENDING`, but the UI should never let it get that far). */
  pendingAction?: PendingActionKind;
  deposit: Money;
  /** Story 3.7: the balance's own amount and state -- drives "Pay balance"
   * (client) and "Mark paid in person" (provider). The balance row's own
   * "View payment record" link lives in `BookingCard.tsx`/`BookingsPage
   * .tsx` instead of here (review follow-up: this component renders nothing
   * once the booking leaves `locked`, which is exactly when a settled
   * booking's own link would need to keep showing). */
  balance: Money;
  balanceState: BalanceState;
  /** UTC epoch seconds -- `null` for a pre-3.4 booking with no slot. Gates
   * appointment-timed actions, including "Pay balance" and the dispute
   * window. */
  slotStartsAt: number | null;
  /** UTC epoch seconds calculated by the server; `null` when the slot time is unknown. */
  disputeDeadline: number | null;
  /** UTC epoch seconds -- when the provider marked the client as arrived,
   * `null` until marked. */
  arrivedAt: number | null;
  /** UTC epoch seconds -- absent/null means no free-cancellation deadline
   * (no countdown; cancel stays available). */
  cancelDeadline?: number | null;
  /** UTC epoch seconds from the booking payload. Drives cancellation and
   * dispute-window display timing; never trust the browser clock alone.
   * Resynced on each refetch. */
  serverTime?: number;
  session?: Session;
  /** Issue #44: the wallet address that opened the dispute (when one is
   * open and unresolved). Used to show "Withdraw dispute" to the opener
   * only. */
  disputeOpenedByWallet?: string | null;
  /** Issue #158: the address stored for this booking's shop, shown (and
   * copyable) on the booking for the client and the shop alike. Never a
   * newly generated address -- the same one the escrow already pays. */
  receivingAddress?: string | null;
  /** Called once an action's signed transaction has actually been relayed
   * (escrow actions), or once a balance action's own final outcome is
   * known -- the caller's own cue to refetch its list/view. May return the
   * refetch's own promise (review follow-up: "Pay balance" awaits it after
   * an ambiguous `PAYMENT_UNAVAILABLE` outcome, so it never re-enables
   * itself on stale data); a caller that returns nothing still works
   * exactly as before. */
  onActionSubmitted?: () => unknown;
  onUnauthorized?: () => void;
}

/** Story 3.6 (review round): each dispute reason is bound to whichever role
 * may actually claim it -- a client may claim that the client is
 * cancelling, that the provider did not show up, or a plain disagreement; a
 * provider's own three mirror that (the backend refuses any other
 * combination, `400 INVALID_REASON`). */
const DISPUTE_REASON_OPTIONS: Record<"client" | "provider", Array<{ value: DisputeReason; label: string }>> = {
  client: [
    { value: "client-cancel", label: "I'm cancelling" },
    { value: "provider-no-show", label: "The provider didn't show up" },
    { value: "disagreement", label: "We disagree about what happened" },
  ],
  provider: [
    { value: "provider-cancel", label: "I'm cancelling" },
    { value: "client-no-show", label: "The client didn't show up" },
    { value: "disagreement", label: "We disagree about what happened" },
  ],
};

/** EXPERIENCE.md's own "Cancelling and resolution" copy: the policy's own
 * words, stated before any signature is ever asked for, kept strictly
 * separate from what the chain has actually done. Never names "the clinic"
 * (implementation vocabulary never reaches users past its own domain, and
 * this product is vertical-agnostic besides) -- always "the provider", and
 * phrased from *this* viewer's own side ("to you" rather than "to the
 * client" when the viewer is the client, and symmetrically for the
 * provider). */
function policyStatement(suggestedOutcome: "refund-client" | "pay-provider" | undefined, depositLabel: string, viewer: "client" | "provider"): string {
  if (suggestedOutcome === "refund-client") {
    const recipient = viewer === "client" ? "you" : "the client";
    return `Your booking policy says this returns all ${depositLabel} to ${recipient}.`;
  }
  if (suggestedOutcome === "pay-provider") {
    const recipient = viewer === "provider" ? "you" : "the provider";
    return `Your booking policy says the full ${depositLabel} deposit goes to ${recipient}.`;
  }
  return "Your booking policy has no automatic outcome for a plain disagreement.";
}

type ActionKind = "complete" | "approve" | "release" | "withdraw-dispute";

type DisputeStep =
  | { kind: "idle" }
  | { kind: "picking-reason" }
  | { kind: "confirming"; reason: DisputeReason; suggestedOutcome: "refund-client" | "pay-provider" | undefined; unsignedXdr: string };

/** Story 3.7's own balance actions -- kept distinct from `ActionKind` above
 * (escrow actions) since they hit an entirely separate pair of routes
 * (`/balance/pay`+`/balance/submit`, `/balance/mark-cash`), never the
 * escrow submit endpoint. `"confirming-balance"` is its own state (review
 * follow-up) rather than reusing `"pay-balance"` for the whole call: unlike
 * the escrow actions' own submit (a quick relay the reconciler confirms
 * later), `submitBalancePayment` itself polls to a final on-chain result,
 * which can take up to the built transaction's own 5-minute timeout --
 * "Confirm with your passkey…" would sit there, wrong, for all of it. */
type BalanceActionKind =
  | "pay-balance"
  | "confirming-balance"
  | "swap-build"
  | "swap-confirm"
  | "mark-cash"
  | "mark-arrived";

export interface BalanceSwapPanelProps {
  loading: boolean;
  assets?: BalanceSwapConvertibleAssetsResponse["assets"];
  preview?: { quote: BalanceSwapQuote; unsignedXdr: string };
  busyAction?: string;
  isBusy: boolean;
  /** Formatted balance label (TRY), e.g. "1,400.00 TRY". */
  balanceLabel: string;
  onPick: (asset: BalanceSwapAssetView) => void;
  onConfirm: () => void;
  onChooseAnother: () => void;
  onClose: () => void;
}

/**
 * Issue #257: the booking-screen balance swap panel. Lists the client's
 * spendable convertible assets (reserve and open offers already kept back),
 * then shows the quoted path, maximum send amount and expiry before the
 * client signs. Pure presentational -- every action is a callback.
 */
export function BalanceSwapPanel({
  loading,
  assets,
  preview,
  busyAction,
  isBusy,
  balanceLabel,
  onPick,
  onConfirm,
  onChooseAnother,
  onClose,
}: BalanceSwapPanelProps) {
  return (
    <div className="booking-card__dispute-panel" aria-label="Pay balance with another asset">
      {loading && <p>Loading your assets…</p>}
      {!loading && !preview && assets && assets.length === 0 && (
        <p>No spendable asset on your account can cover this balance right now.</p>
      )}
      {!loading && !preview && assets && assets.length > 0 && (
        <>
          <p>Choose an asset to convert into the balance's USDC. Your minimum XLM reserve and open offers stay untouched.</p>
          <div className="booking-card__actions">
            {assets.map((entry) => (
              <button
                key={`${entry.asset.code}:${entry.asset.issuer ?? "native"}`}
                type="button"
                className="button-ghost"
                disabled={isBusy}
                onClick={() => onPick(entry.asset)}
              >
                {busyAction === "swap-build"
                  ? "Confirm with your passkey…"
                  : `Pay with ${entry.asset.code} (up to ${smallestUnitToDecimalInput(entry.maxSendAmount)} ${entry.asset.code})`}
              </button>
            ))}
            <button type="button" className="button-ghost" disabled={isBusy} onClick={onClose}>
              Never mind
            </button>
          </div>
        </>
      )}
      {preview && (
        <>
          <p>
            <strong>Review this swap before signing</strong>
          </p>
          <p>
            You send at most {smallestUnitToDecimalInput(preview.quote.maxSendAmount)} {preview.quote.sourceAsset.code} and receive the full balance of {balanceLabel} in USDC.
          </p>
          <p>
            The USDC arrives in your own account. Use Pay balance afterwards to pay the shop.
          </p>
          {preview.quote.path.length > 0 && (
            <p>
              Route: {preview.quote.sourceAsset.code} → {preview.quote.path.map((hop) => hop.code).join(" → ")} → {preview.quote.destinationAsset.code}
            </p>
          )}
          <p>Quote expires at {new Date(preview.quote.expiresAt * 1000).toLocaleTimeString()}.</p>
          <div className="booking-card__actions">
            <button type="button" className="button-primary" disabled={isBusy} onClick={onConfirm}>
              {busyAction === "swap-confirm"
                ? "Confirm with your passkey…"
                : busyAction === "confirming-balance"
                  ? "Confirming…"
                  : "Sign and pay with swap"}
            </button>
            <button type="button" className="button-ghost" disabled={isBusy} onClick={onChooseAnother}>
              Choose another asset
            </button>
          </div>
        </>
      )}
    </div>
  );
}

type WalletConfirm =
  | { kind: "complete"; address: string }
  | { kind: "approve"; address: string }
  | { kind: "release"; address: string }
  | { kind: "dispute"; address: string; reason: DisputeReason }
  | { kind: "pay-balance"; address: string };

/**
 * The role-correct action buttons for one booking (Story 3.6): "Mark
 * appointment complete" (provider, from `funded` only), "Approve" (client,
 * from `funded` or `completed`), "Release deposit" (provider, from
 * `approved`), and "Open a dispute" (either side, from any pre-dispute
 * state during the seven days starting at the appointment) -- each reuses
 * 3.4's own `signXdr` + `submitSignedTransaction`
 * pair. Shared by `BookingCard.tsx` (My bookings, and the panel's card view
 * below 1024px) and `BookingsPage.tsx`'s desktop table, so the
 * sign-and-submit flow for every action lives in exactly one place. No
 * action is ever shown once the lifecycle has reached `disputed`,
 * `released` or `resolved`, or while `pendingAction` is set. Story 3.7
 * adds "Pay balance" (client) and "Mark paid in person" (provider),
 * entirely separate routes from the escrow actions above (AD-3).
 */
export function BookingActions({
  viewer,
  id,
  escrowState,
  lifecycle,
  pendingAction,
  deposit,
  balance,
  balanceState,
  slotStartsAt,
  disputeDeadline,
  arrivedAt,
  cancelDeadline,
  serverTime,
  session,
  disputeOpenedByWallet,
  receivingAddress,
  onActionSubmitted,
  onUnauthorized,
}: BookingActionsProps) {
  const [busyAction, setBusyAction] = useState<ActionKind | "dispute" | BalanceActionKind | undefined>(undefined);
  const [notice, setNotice] = useState<{ text: string; alert?: boolean } | undefined>(undefined);
  const [disputeStep, setDisputeStep] = useState<DisputeStep>({ kind: "idle" });
  const [confirmingCash, setConfirmingCash] = useState(false);
  const [walletConfirm, setWalletConfirm] = useState<WalletConfirm | undefined>();
  const [syncedAtMs, setSyncedAtMs] = useState(() => Date.now());
  const [, setTick] = useState(0);
  const errorNoticeRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    if (notice?.alert) {
      errorNoticeRef.current?.focus();
    }
  }, [notice]);

  useEffect(() => {
    setSyncedAtMs(Date.now());
  }, [serverTime, cancelDeadline, slotStartsAt]);

  useEffect(() => {
    if (serverTime == null) return;
    const interval = setInterval(() => setTick((n) => n + 1), 1_000);
    return () => clearInterval(interval);
  }, [serverTime]);
  /** Review follow-up (item 8): an ambiguous `PAYMENT_UNAVAILABLE` after the
   * client already signed means Pactly itself does not yet know whether the
   * payment landed -- "Pay balance" stays hidden/disabled until a refetch
   * of this booking confirms it is still `unpaid`, so the client can never
   * fire a second real payment while the first one's outcome is unknown. */
  const [verifyingBalance, setVerifyingBalance] = useState(false);
  /** Issue #257: balance swap flow -- list spendable convertible assets,
   * show the quoted path/max send/expiry before signing, then sign and
   * submit through the balance-payment pipeline. */
  const [swapPanelOpen, setSwapPanelOpen] = useState(false);
  const [swapAssets, setSwapAssets] = useState<BalanceSwapConvertibleAssetsResponse["assets"] | undefined>(undefined);
  const [swapAssetsLoading, setSwapAssetsLoading] = useState(false);
  const [swapPreview, setSwapPreview] = useState<{ quote: BalanceSwapQuote; unsignedXdr: string } | undefined>(undefined);
  /** Issue #22: the note and evidence hash the disputing party attaches to
   * the dispute before confirming it. */
  const [disputeNote, setDisputeNote] = useState("");
  const [disputeEvidenceHash, setDisputeEvidenceHash] = useState("");
  const [withdrawConfirm, setWithdrawConfirm] = useState(false);
  const formatTryAmount = useFormatTry();

  function describeFailure(error: unknown): string {
    if (error instanceof ApiError) {
      if (error.code === "DEPOSIT_RELEASED") {
        return "The deposit was already released, so a dispute cannot be opened.";
      }
      if (error.code === "BOOKING_STATE" || error.code === "ACTION_PENDING") {
        return "This booking has already moved on -- refresh to see its current state.";
      }
      if (error.code === "INVALID_REASON") {
        return "That reason isn't available for you to claim on this booking.";
      }
      if (error.code === "NOTHING_TO_PAY") {
        return "There's nothing to pay -- the balance is already zero.";
      }
      if (error.code === "PAYMENT_FAILED") {
        return "The payment could not be completed. The balance is still unpaid.";
      }
      if (error.code === "PAYMENT_UNAVAILABLE") {
        return "The payment network is unavailable right now. The balance is still unpaid -- try again shortly.";
      }
      if (error.code === "XDR_MISMATCH") {
        return "That transaction no longer matches -- refresh and try again.";
      }
      if (error.code === "SWAP_QUOTE_EXPIRED") {
        return "That swap quote expired. Nothing changed -- get a new quote.";
      }
      if (error.code === "INVALID_ASSET") {
        return error.message || "That asset is not valid on Stellar.";
      }
      return error.message;
    }
    return "Connection dropped. Nothing changed.";
  }

  function walletAddressIsCurrent(shownAddress: string): boolean {
    return !signingAddressMismatch(shownAddress, session?.walletAddress)
      && !signingAddressMismatch(shownAddress, session?.walletAddress);
  }

  async function confirmWalletAction(): Promise<void> {
    if (!walletConfirm || !session) return;
    if (!walletAddressIsCurrent(walletConfirm.address)) {
      setNotice({ text: "The signing wallet changed. Refresh and try again.", alert: true });
      setWalletConfirm(undefined);
      return;
    }
    switch (walletConfirm.kind) {
      case "complete":
        await runAction("complete", () => completeAppointment(id, session), "Marked complete. Waiting for it to confirm.");
        break;
      case "approve":
        await runAction("approve", () => approveAppointment(id, session), "Approved. Waiting for it to confirm.");
        break;
      case "release":
        await runAction(
          "release",
          (assertionToken) => releaseDeposit(id, session, assertionToken!),
          "Released. Waiting for it to confirm.",
          true,
        );
        break;
      case "dispute":
        await pickDisputeReason(walletConfirm.reason);
        break;
      case "pay-balance":
        await handlePayBalance();
        break;
    }
    setWalletConfirm(undefined);
  }

  async function runAction(
    kind: ActionKind,
    build: (assertionToken?: string) => Promise<ActionResponse>,
    successNotice: string,
    freshPasskey = false,
  ): Promise<void> {
    if (!session || busyAction) return;
    setBusyAction(kind);
    setNotice(undefined);
    try {
      const result = await runTxPipeline({
        action: kind,
        assertionScope: freshPasskey ? () => assertMoneyAction(session) : undefined,
        build: async (assertionToken) => {
          const built = await build(assertionToken);
          return { unsignedXdr: built.unsignedXdr };
        },
        sign: (unsignedXdr, assertionToken) => signXdr(unsignedXdr, session.walletAddress, assertionToken),
        submit: (signedXdr) => submitSignedTransaction(id, signedXdr, session),
      });
      if (result.status === "done") {
        setNotice({ text: successNotice });
        onActionSubmitted?.();
      } else if (result.failure.failureClass === "session-expired") {
        onUnauthorized?.();
      } else {
        setNotice({ text: result.failure.message, alert: true });
      }
    } finally {
      setBusyAction(undefined);
    }
  }

  async function confirmDispute(): Promise<void> {
    if (disputeStep.kind !== "confirming" || !session) return;
    setBusyAction("dispute");
    setNotice(undefined);
    try {
      const result = await runTxPipeline({
        action: "open dispute",
        build: async () => ({ unsignedXdr: disputeStep.unsignedXdr }),
        sign: (unsignedXdr) => signXdr(unsignedXdr, session.walletAddress),
        submit: (signedXdr) => submitSignedTransaction(id, signedXdr, session),
      });
      if (result.status === "done") {
        setDisputeStep({ kind: "idle" });
        setNotice({ text: 'This needs resolution now. It reads "In resolution" until Pactly resolves it.' });
        onActionSubmitted?.();
      } else if (result.failure.failureClass === "session-expired") {
        onUnauthorized?.();
      } else {
        setNotice({ text: result.failure.message, alert: true });
      }
    } finally {
      setBusyAction(undefined);
    }
  }

  async function pickDisputeReason(reason: DisputeReason): Promise<void> {
    if (!session) return;
    setBusyAction("dispute");
    setNotice(undefined);
    try {
      let assertionToken: string;
      try {
        assertionToken = await assertMoneyAction(session);
      } catch {
        setNotice({ text: "You didn't sign. Nothing changed -- try again whenever you're ready." });
        return;
      }
      const result = await openDispute(id, reason, session, assertionToken);
      setDisputeStep({ kind: "confirming", reason, suggestedOutcome: result.suggestedOutcome, unsignedXdr: result.unsignedXdr });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthorized?.();
        return;
      }
      setNotice({ text: describeFailure(error), alert: true });
    } finally {
      setBusyAction(undefined);
    }
  }

  async function loadSwapAssets(activeSession: Session): Promise<void> {
    setSwapAssetsLoading(true);
    setSwapAssets(undefined);
    try {
      const result = await listBalanceSwapAssets(id, activeSession);
      setSwapAssets(result.assets);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthorized?.();
        return;
      }
      setNotice({ text: describeFailure(error), alert: true });
      setSwapPanelOpen(false);
    } finally {
      setSwapAssetsLoading(false);
    }
  }

  async function handleOpenSwap(): Promise<void> {
    if (!session || busyAction) return;
    setNotice(undefined);
    setSwapPreview(undefined);
    setSwapPanelOpen(true);
    await loadSwapAssets(session);
  }

  async function handleBuildSwap(asset: BalanceSwapAssetView): Promise<void> {
    if (!session || busyAction) return;
    setBusyAction("swap-build");
    setNotice(undefined);
    try {
      let assertionToken: string;
      try {
        assertionToken = await assertMoneyAction(session);
      } catch {
        setNotice({ text: "You didn't sign. Nothing changed -- try again whenever you're ready." });
        return;
      }
      const sourceAssets = asset.issuer ? [{ code: asset.code, issuer: asset.issuer }] : [];
      const built = await buildBalanceSwap(id, sourceAssets, session, assertionToken);
      setSwapPreview({ quote: built.quote, unsignedXdr: built.unsignedXdr });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthorized?.();
        return;
      }
      setNotice({ text: describeFailure(error), alert: true });
    } finally {
      setBusyAction(undefined);
    }
  }

  async function handleConfirmSwap(): Promise<void> {
    if (!session || !swapPreview || busyAction) return;
    setBusyAction("swap-confirm");
    setNotice(undefined);
    try {
      const preview = swapPreview;
      const result = await runTxPipeline({
        action: "swap balance",
        build: async () => ({ unsignedXdr: preview.unsignedXdr }),
        sign: (unsignedXdr) => signXdr(unsignedXdr, session.walletAddress),
        submit: (signedXdr) => submitBalanceSwap(id, signedXdr, session),
        confirm: async () => {
          setVerifyingBalance(true);
          try {
            await onActionSubmitted?.();
          } finally {
            setVerifyingBalance(false);
          }
          return "unknown" as const;
        },
        onStage: (stage) => {
          if (stage === "submitting") setBusyAction("confirming-balance");
        },
      });
      if (result.status === "done") {
        setSwapPreview(undefined);
        setSwapPanelOpen(false);
        setSwapAssets(undefined);
        setNotice({ text: "Swap complete. You now hold the USDC -- pay the balance to finish." });
        onActionSubmitted?.();
      } else if (result.failure.failureClass === "session-expired") {
        onUnauthorized?.();
      } else if (result.failure.failureClass === "connection-lost-unknown-outcome") {
        setNotice({
          text: "We couldn't confirm whether this swap went through. Checking your balance before you can try again…",
          alert: true,
        });
      } else {
        if (result.failure.code === "SWAP_QUOTE_EXPIRED" || result.failure.code === "XDR_MISMATCH" || result.failure.code === "PAYMENT_FAILED") {
          // A stale path moved no funds: clear the quote and offer a fresh one.
          setSwapPreview(undefined);
          void loadSwapAssets(session);
          setNotice({ text: describeFailure(new ApiError({ code: result.failure.code ?? "", message: result.failure.message }, result.failure.status ?? 0)), alert: true });
        } else {
          setNotice({ text: result.failure.message, alert: true });
        }
      }
    } finally {
      setBusyAction(undefined);
    }
  }

  /**
   * "Pay balance" (client only): builds the unsigned payment, signs it, and
   * relays it through `/balance/submit` -- distinct from `runAction` above
   * since it hits a wholly separate pair of routes (AD-3: the balance
   * payment never touches the escrow submit endpoint), even though the
   * sign-then-submit shape is otherwise identical. The success notice reads
   * "Paid through Pactly" only once the ledger has actually confirmed
   * (`submitBalancePayment` itself polls to a final result before
   * resolving), never merely on submission. Split into two `try` blocks
   * (review follow-up) so only a failure *after* the signature returns --
   * build, and a declined signature, can never leave money in an unknown
   * state -- gets the ambiguous-outcome treatment below.
   */
  async function handlePayBalance(): Promise<void> {
    if (!session || busyAction) return;
    setBusyAction("pay-balance");
    setNotice(undefined);
    try {
      const result = await runTxPipeline({
        action: "pay balance",
        build: async () => {
          const built = await buildBalancePayment(id, session);
          return { unsignedXdr: built.unsignedXdr };
        },
        sign: (unsignedXdr) => signXdr(unsignedXdr, session.walletAddress),
        submit: (signedXdr) => submitBalancePayment(id, signedXdr, session),
        // Unknown outcome: check status via the caller's refetch, never
        // blindly resubmit. Still-unpaid is reported by the refreshed UI.
        confirm: async () => {
          setVerifyingBalance(true);
          try {
            await onActionSubmitted?.();
          } finally {
            setVerifyingBalance(false);
          }
          return "unknown" as const;
        },
        onStage: (stage) => {
          if (stage === "submitting") setBusyAction("confirming-balance");
        },
      });
      if (result.status === "done") {
        setNotice({ text: "Paid through Pactly." });
        onActionSubmitted?.();
      } else if (result.failure.failureClass === "session-expired") {
        onUnauthorized?.();
      } else if (result.failure.failureClass === "connection-lost-unknown-outcome") {
        setNotice({
          text: "We couldn't confirm whether this payment went through. Checking your balance before you can try again…",
          alert: true,
        });
      } else {
        setNotice({ text: result.failure.message, alert: true });
      }
    } finally {
      setBusyAction(undefined);
    }
  }

  /** "Mark paid in person" (provider only), behind its own confirm step
   * (the spec's own "Always" rule) -- no signature, no XDR: this is Pactly's
   * own record of a payment that already happened off-chain. */
  async function handleMarkCash(): Promise<void> {
    if (!session || busyAction) return;
    setBusyAction("mark-cash");
    setNotice(undefined);
    try {
      await markBalancePaidCash(id, session);
      setConfirmingCash(false);
      setNotice({ text: "Marked paid in person." });
      onActionSubmitted?.();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthorized?.();
        return;
      }
      setNotice({ text: describeFailure(error), alert: true });
    } finally {
      setBusyAction(undefined);
    }
  }

  /** "Mark arrived" (provider only) -- the shop records when the client walks
   * in, at or after the appointment start. No signature needed. */
  async function handleMarkArrived(): Promise<void> {
    if (!session || busyAction) return;
    setBusyAction("mark-arrived");
    setNotice(undefined);
    try {
      await markBookingArrived(id, session);
      setNotice({ text: "Marked arrived." });
      onActionSubmitted?.();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthorized?.();
        return;
      }
      setNotice({ text: describeFailure(error), alert: true });
    } finally {
      setBusyAction(undefined);
    }
  }

  async function handleWithdrawDispute(): Promise<void> {
    if (!session || busyAction) return;
    setBusyAction("withdraw-dispute");
    setNotice(undefined);
    setWithdrawConfirm(false);
    try {
      const result = await withdrawDispute(id, session);
      if (result.escrowState === "locked") {
        setNotice({ text: "Dispute withdrawn. The booking is back to locked." });
      } else {
        setNotice({ text: "Dispute could not be withdrawn -- it may have already been resolved." });
      }
      onActionSubmitted?.();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onUnauthorized?.();
        return;
      }
      setNotice({ text: describeFailure(error), alert: true });
    } finally {
      setBusyAction(undefined);
    }
  }

  const action = lifecycle.action;
  const isPending = Boolean(pendingAction);
  const canAct = Boolean(session) && escrowState === "locked" && !isPending;
  const canComplete = canAct && viewer === "provider" && action === "funded";
  const canApprove = canAct && viewer === "client" && (action === "funded" || action === "completed");
  const canRelease = canAct && viewer === "provider" && action === "approved";
  const canOpenAction = canAct && action !== "disputed" && action !== "released" && action !== "resolved";
  const canDispute = canOpenAction && isDisputeWindowOpen({ slotStartsAt, disputeDeadline, serverTime, syncedAtMs });
  // A missing deadline means there is no free-cancel window to gate on --
  // the cancel shortcut stays available. When both values are present,
  // openness follows the server clock (plus local elapsed since sync).
  const freeCancelOpen =
    cancelDeadline == null || serverTime == null
      ? true
      : isFreeCancelOpen({ cancelDeadline, serverTime, syncedAtMs });
  const freeWindowEnded = cancelDeadline != null && serverTime != null && !freeCancelOpen;
  const canFreeCancel = canOpenAction && freeCancelOpen;
  const hasBalanceToPay = balance.amount !== "0";
  const appointmentNotStarted = slotStartsAt === null || slotStartsAt > Math.floor(Date.now() / 1000);
  const canPayBalance = canAct && viewer === "client" && balanceState === "unpaid" && hasBalanceToPay && appointmentNotStarted && !verifyingBalance;
  const canMarkCash = canAct && viewer === "provider" && balanceState === "unpaid" && hasBalanceToPay;
  const canMarkArrived = canAct && viewer === "provider" && arrivedAt === null && !appointmentNotStarted;
  // Issue #44: can withdraw dispute if the viewer is the opener and the dispute is unresolved
  const canWithdrawDispute = session != null &&
    escrowState !== "refunded" &&
    escrowState !== "released" &&
    lifecycle.action === "disputed" &&
    disputeOpenedByWallet === session.walletAddress &&
    !isPending;
  const isBusy = busyAction !== undefined;

  if (isPending) {
    // A release that was signed and relayed but has not been applied on
    // chain is retryable, always against the same persisted escrow. The
    // backend refuses the retry (and reports "already released") once the
    // chain shows it applied, so this is the only action shown here.
    const canRetryRelease = pendingAction === "release" && viewer === "provider" && Boolean(session);
    return (
      <div className="booking-actions">
        {walletConfirm && (
          <WalletAddressConfirm
            address={walletConfirm.address}
            confirmLabel="Confirm and release"
            busy={isBusy}
            onConfirm={() => void confirmWalletAction()}
            onCancel={() => setWalletConfirm(undefined)}
          />
        )}
        {!notice && (
          <p className="booking-card__notice" aria-live="polite">
            {canRetryRelease
              ? "Your release signature was sent but hasn't been confirmed yet."
              : "Waiting for the network to confirm."}
          </p>
        )}
        {canRetryRelease && (
          <div className="booking-card__actions">
            <button
              type="button"
              className="button-primary"
              disabled={isBusy}
              onClick={() => setWalletConfirm({ kind: "release", address: session!.walletAddress })}
            >
              {busyAction === "release" ? "Confirm with your passkey…" : "Retry release"}
            </button>
          </div>
        )}
        {notice && (
          <p
            ref={notice.alert ? errorNoticeRef : undefined}
            className={`booking-card__notice${notice.alert ? " booking-card__notice--alert" : ""}`}
            role={notice.alert ? "alert" : undefined}
            aria-live={notice.alert ? "assertive" : "polite"}
            tabIndex={notice.alert ? -1 : undefined}
          >
            {notice.text}
          </p>
        )}
      </div>
    );
  }

  if (
    !canComplete &&
    !canApprove &&
    !canRelease &&
    !canDispute &&
    !canFreeCancel &&
    !canPayBalance &&
    !canMarkCash &&
    !canMarkArrived &&
    !confirmingCash &&
    disputeStep.kind === "idle" &&
    !notice &&
    !arrivedAt &&
    !receivingAddress
  ) {
    return null;
  }

  return (
    <div className="booking-actions">
      <ReceivingAddress address={receivingAddress} />
      {walletConfirm && (
        <WalletAddressConfirm
          address={walletConfirm.address}
          confirmLabel={
            walletConfirm.kind === "dispute"
              ? "Confirm and open dispute"
              : walletConfirm.kind === "pay-balance"
                ? "Confirm and pay"
                : walletConfirm.kind === "release"
                  ? "Confirm and release"
                  : "Confirm and continue"
          }
          busy={isBusy}
          onConfirm={() => void confirmWalletAction()}
          onCancel={() => setWalletConfirm(undefined)}
        />
      )}
      {freeWindowEnded && canOpenAction && disputeStep.kind === "idle" && (
        <p className="booking-card__notice" aria-live="polite">
          The free-cancellation window has ended.
        </p>
      )}
      {disputeStep.kind === "idle" && (canComplete || canApprove || canRelease || canDispute || canFreeCancel) && (
        <div className="booking-card__actions">
          {canComplete && (
            <button
              type="button"
              className="button-primary"
              disabled={isBusy}
              onClick={() => setWalletConfirm({ kind: "complete", address: session!.walletAddress })}
            >
              {busyAction === "complete" ? "Confirm with your passkey…" : "Mark appointment complete"}
            </button>
          )}
          {canApprove && (
            <button
              type="button"
              className="button-primary"
              disabled={isBusy}
              onClick={() => setWalletConfirm({ kind: "approve", address: session!.walletAddress })}
            >
              {busyAction === "approve" ? "Confirm with your passkey…" : "Approve"}
            </button>
          )}
          {canRelease && (
            <button
              type="button"
              className="button-primary"
              disabled={isBusy}
              onClick={() => setWalletConfirm({ kind: "release", address: session!.walletAddress })}
            >
              {busyAction === "release" ? "Confirm with your passkey…" : "Release deposit"}
            </button>
          )}
          {(canDispute || canFreeCancel) && (
            <>
              {canFreeCancel && (
                <button
                  type="button"
                  className="button-ghost"
                  disabled={isBusy}
                  onClick={() => setWalletConfirm({
                    kind: "dispute",
                    address: session!.walletAddress,
                    reason: viewer === "client" ? "client-cancel" : "provider-cancel",
                  })}
                >
                  {busyAction === "dispute" ? "Opening…" : "Cancel booking"}
                </button>
              )}
              {canDispute && (
                <button type="button" className="button-ghost" disabled={isBusy} aria-label="Open a dispute" onClick={() => setDisputeStep({ kind: "picking-reason" })}>
                  Open a dispute
                </button>
              )}
            </>
          )}
        </div>
      )}

      {canPayBalance && !confirmingCash && disputeStep.kind === "idle" && (
        <div className="booking-card__balance-actions">
          <p className="booking-card__balance-note">{LOCAL_CURRENCY_UNAVAILABLE_NOTE}</p>
          <div className="booking-card__actions">
            <button type="button" className="button-primary" disabled={isBusy} onClick={() => setWalletConfirm({ kind: "pay-balance", address: session!.walletAddress })}>
              {busyAction === "pay-balance"
                ? "Confirm with your passkey…"
                : busyAction === "confirming-balance"
                  ? "Confirming…"
                  : `Pay balance (${formatTryAmount(balance.amount)})`}
            </button>
            <button type="button" className="button-ghost" disabled={isBusy || swapPanelOpen} onClick={() => void handleOpenSwap()}>
              Pay with another asset
            </button>
          </div>
          {swapPanelOpen && (
            <BalanceSwapPanel
              loading={swapAssetsLoading}
              assets={swapAssets}
              preview={swapPreview}
              busyAction={busyAction}
              isBusy={isBusy}
              balanceLabel={formatTryAmount(balance.amount)}
              onPick={(asset) => void handleBuildSwap(asset)}
              onConfirm={() => void handleConfirmSwap()}
              onChooseAnother={() => setSwapPreview(undefined)}
              onClose={() => {
                setSwapPanelOpen(false);
                setSwapPreview(undefined);
              }}
            />
          )}
        </div>
      )}

      {canMarkCash && !confirmingCash && disputeStep.kind === "idle" && (
        <div className="booking-card__actions">
          <button type="button" className="button-ghost" disabled={isBusy} aria-label="Mark paid in person" onClick={() => setConfirmingCash(true)}>
            Mark paid in person
          </button>
        </div>
      )}

      {canMarkArrived && !confirmingCash && disputeStep.kind === "idle" && (
        <div className="booking-card__actions">
          <button type="button" className="button-primary" disabled={isBusy} onClick={() => void handleMarkArrived()}>
            {busyAction === "mark-arrived" ? "Marking…" : "Mark client arrived"}
          </button>
        </div>
      )}

      {arrivedAt && viewer === "client" && (
        <p className="booking-card__notice" aria-live="polite">
          Marked arrived
        </p>
      )}

      {confirmingCash && (
        <div className="booking-card__dispute-panel">
          <p>Confirm this client already paid the {formatTryAmount(balance.amount)} balance in person.</p>
          <div className="booking-card__actions">
            <button type="button" className="button-primary" disabled={isBusy} aria-label="Confirm paid in person" onClick={() => void handleMarkCash()}>
              {busyAction === "mark-cash" ? "Saving…" : "Confirm, paid in person"}
            </button>
            <button type="button" className="button-ghost" disabled={isBusy} aria-label="Cancel" onClick={() => setConfirmingCash(false)}>
              Never mind
            </button>
          </div>
        </div>
      )}

      {disputeStep.kind === "picking-reason" && (
        <div className="booking-card__dispute-panel">
          <p>What's this about?</p>
          <div className="booking-card__actions">
            <label>
              Note (optional)
              <input
                className="input"
                value={disputeNote}
                onChange={(e) => setDisputeNote(e.target.value)}
                placeholder="Add a note about this dispute"
              />
            </label>
            <label>
              Evidence hash (optional)
              <input
                className="input"
                value={disputeEvidenceHash}
                onChange={(e) => setDisputeEvidenceHash(e.target.value)}
                placeholder="SHA-256 hash of a document (64 hex chars)"
              />
            </label>
            {DISPUTE_REASON_OPTIONS[viewer].map((option) => (
              <button
                key={option.value}
                type="button"
                className="button-ghost"
                disabled={isBusy}
                onClick={() => setWalletConfirm({ kind: "dispute", address: session!.walletAddress, reason: option.value })}
              >
                {option.label}
              </button>
            ))}
            <button type="button" className="button-ghost" disabled={isBusy} aria-label="Cancel" onClick={() => setDisputeStep({ kind: "idle" })}>
              Never mind
            </button>
          </div>
        </div>
      )}

      {disputeStep.kind === "confirming" && (
        <div className="booking-card__dispute-panel">
          <p>{policyStatement(disputeStep.suggestedOutcome, formatTryAmount(deposit.amount), viewer)}</p>
          <p>This needs resolution. Pactly will resolve it as the named dispute resolver -- nothing moves until then.</p>
          <WalletAddressConfirm
            address={session!.walletAddress}
            confirmLabel={busyAction === "dispute" ? "Confirm with your passkey…" : "Confirm and open dispute"}
            cancelLabel="Never mind"
            busy={isBusy}
            onConfirm={() => void confirmDispute()}
            onCancel={() => setDisputeStep({ kind: "idle" })}
          />
        </div>
      )}

      {notice && (
        <p
          ref={notice.alert ? errorNoticeRef : undefined}
          className={`booking-card__notice${notice.alert ? " booking-card__notice--alert" : ""}`}
          role={notice.alert ? "alert" : undefined}
          aria-live={notice.alert ? "assertive" : "polite"}
          tabIndex={notice.alert ? -1 : undefined}
        >
          {notice.text}
        </p>
      )}

      {canWithdrawDispute && disputeStep.kind === "idle" && (
        <div className="booking-card__dispute-panel">
          <p>You opened this dispute. You can withdraw it to restore the booking to locked -- the deposit stays where it was, and the dispute note remains on record.</p>
          {withdrawConfirm ? (
            <div className="booking-card__actions">
              <button type="button" className="button-primary" disabled={isBusy} onClick={() => void handleWithdrawDispute()}>
                {busyAction === "withdraw-dispute" ? "Withdrawing…" : "Confirm withdrawal"}
              </button>
              <button type="button" className="button-ghost" disabled={isBusy} onClick={() => setWithdrawConfirm(false)}>
                Never mind
              </button>
            </div>
          ) : (
            <button type="button" className="button-ghost" disabled={isBusy} onClick={() => setWithdrawConfirm(true)}>
              Withdraw dispute
            </button>
          )}
        </div>
      )}
    </div>
  );
}
