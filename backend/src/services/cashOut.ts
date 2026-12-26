/**
 * Issue #1 (Story 2.3): a provider turns released USDC into local currency.
 *
 * The provider's key never leaves their own wallet: `start` opens a SEP-6
 * withdraw, builds an unsigned USDC payment to the anchor's treasury (with
 * the anchor's memo) and stores its hash; the panel has the provider sign
 * it; `submit` relays it only if the signed envelope's hash still matches;
 * `poll` follows the anchor until it reports `completed`.
 *
 * Plain words only at this boundary (`statusLabel`); SEP vocabulary and raw
 * anchor bodies never reach the panel.
 */
import { Horizon, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

import { config } from "../config.js";
import {
  AmountOutOfRangeError,
  AnchorAuthRequiredError,
  AnchorKycError,
  AnchorQuoteUnavailableError,
  Sep12NeedsInfoError,
} from "../anchor/errors.js";
import type { AnchorFetchLike } from "../anchor/http.js";
import {
  ensureSep12Approved,
  submitCustomerFields,
  type Sep12Field,
} from "../anchor/sep12.js";
import { fetchIndicativePrice } from "../anchor/sep38.js";
import { fetchSep6WithdrawLimits, openSep6Withdraw } from "../anchor/sep6-withdraw.js";
import { fetchSep6Transaction } from "../anchor/sep6-deposit.js";
import { resolveUsdcAsset, type ResolveUsdcAssetOptions, type UsdcAsset } from "../anchor/usdc.js";
import { appendAuditEntrySync, auditedTransaction } from "../db/auditLog.js";
import type { Db } from "../db/client.js";
import {
  getCashOutById,
  getCashOutForProvider,
  insertCashOutSync,
  listCashOutsForProvider,
  listUnconfirmedCashOutsForProvider,
  markCashOutSentSync,
  recordCashOutPaymentSubmittedSync,
  releaseCashOutBuiltHashSync,
  updateCashOutSync,
  type CashOutRow,
} from "../db/cashOuts.js";
import { getProviderProfileByWallet } from "../db/providerProfiles.js";
import type { CashOutState } from "../db/schema.js";
import {
  PAYMENT_TIMEOUT_SECONDS,
  buildBalancePaymentTransaction,
  lookupPaymentTransaction,
  smallestUnitToStellarAmount,
  submitBalancePaymentTransaction,
  verifyPaymentTransactionOperations,
  type BuildPaymentDeps,
  type SubmitPaymentDeps,
} from "../payments/stellar.js";
import { PaymentConfirmingError, PaymentFailedError, PaymentUnavailableError } from "../payments/errors.js";
import {
  beginAnchorSep10,
  completeAnchorSep10,
  requireFreshAnchorJwt,
  type GetOrRefreshAnchorJwtDeps,
} from "./auth.js";
import { XdrMismatchError, type PaymentReconcileOutcome, type ReconcilePaymentDeps } from "./booking.js";
import { NotAProviderError } from "./profile.js";

export class CashOutNotFoundError extends Error {
  constructor(message = "That cash-out could not be found.") {
    super(message);
    this.name = "CashOutNotFoundError";
  }
}

export class InsufficientBalanceError extends Error {
  constructor(message = "That's more than your wallet holds right now.") {
    super(message);
    this.name = "InsufficientBalanceError";
  }
}

export class InvalidCashOutAmountError extends Error {
  constructor(message = "Enter an amount to cash out.") {
    super(message);
    this.name = "InvalidCashOutAmountError";
  }
}

export type CashOutStatusLabel =
  | "Waiting for your signature"
  | "Waiting for your transfer"
  | "Confirming payment"
  | "Sent"
  | "Paid out"
  | "Not sent";

const STATUS_LABELS: Record<CashOutState, CashOutStatusLabel> = {
  awaiting_signature: "Waiting for your transfer",
  confirming: "Confirming payment",
  waiting: "Waiting for your transfer",
  sent: "Sent",
  paid_out: "Paid out",
  failed: "Not sent",
};

export interface CashOutLimitsView {
  min?: string;
  max?: string;
  currency?: string;
}

export interface CashOutBalanceView {
  /** Integer string, USDC smallest units (AD-7) -- `"0"` without a trustline. */
  balance: string;
  asset: string;
  hasTrustline: boolean;
  limits?: CashOutLimitsView;
}

export interface CashOutView {
  id: string;
  status: CashOutState;
  statusLabel: CashOutStatusLabel;
  /** The USDC the provider sends, smallest units. */
  amount: { amount: string; asset: string };
  fiat: { amount: string; currency: string };
  /** The anchor's own transaction id, kept for support. */
  anchorTransactionId: string;
  moreInfoUrl?: string;
  /** UTC epoch seconds. */
  createdAt: number;
  sentAt?: number;
  reason?: string;
  /** Anchor unreachable on the last poll: show the last known status. */
  stale?: boolean;
  needsReauth?: boolean;
}

export interface CashOutDeps extends GetOrRefreshAnchorJwtDeps {
  fetchImpl?: AnchorFetchLike;
  now?: () => number;
  /** Overrides the Horizon balance/trustline read. */
  readBalance?: (account: string, assetCode: string, assetIssuer: string) => Promise<{ balance: string; hasTrustline: boolean }>;
  buildPayment?: BuildPaymentDeps;
  submitPayment?: SubmitPaymentDeps;
  /** Issue #249: transaction lookup and USDC asset seams for reconciliation. */
  getTransaction?: (hash: string) => Promise<rpc.Api.GetTransactionResponse>;
  resolveUsdcAsset?: (options?: ResolveUsdcAssetOptions) => Promise<UsdcAsset>;
}

function horizonUrl(): string {
  return config.stellarNetworkPassphrase.startsWith("Public Global Stellar Network")
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
}

async function defaultReadBalance(
  account: string,
  assetCode: string,
  assetIssuer: string,
): Promise<{ balance: string; hasTrustline: boolean }> {
  try {
    const loaded = await new Horizon.Server(horizonUrl()).loadAccount(account);
    const line = loaded.balances.find(
      (balance) => "asset_code" in balance && balance.asset_code === assetCode && balance.asset_issuer === assetIssuer,
    );
    if (!line || !("balance" in line)) {
      return { balance: "0", hasTrustline: false };
    }
    const decimal = String(line.balance);
    const [whole = "0", fraction = ""] = decimal.split(".");
    const smallest = `${whole}${fraction.padEnd(7, "0").slice(0, 7)}`.replace(/^0+(?=\d)/, "");
    return { balance: smallest || "0", hasTrustline: true };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);
    if (name === "NotFoundError" || /not found|404/i.test(message)) {
      return { balance: "0", hasTrustline: false };
    }
    throw new PaymentUnavailableError(`Could not reach Horizon to read the USDC balance: ${message}`);
  }
}

function fiatToMinor(decimal: string): bigint | undefined {
  if (!/^\d+(\.\d+)?$/.test(decimal.trim())) return undefined;
  const [whole = "0", fraction = ""] = decimal.trim().split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
}

function authDeps(deps: CashOutDeps): GetOrRefreshAnchorJwtDeps {
  return {
    now: deps.now,
    tomlFetch: deps.tomlFetch ?? deps.fetchImpl,
    sep10Fetch: deps.sep10Fetch ?? deps.fetchImpl,
  };
}

function effectiveCashOutStatus(row: CashOutRow, nowSeconds: number): CashOutState {
  if (
    row.paymentTxHash === null
    && row.paymentBuiltHash
    && row.paymentSubmittedAt !== null
    && row.status !== "paid_out"
  ) {
    if (row.status !== "failed") return "confirming";
    if (row.paymentBuiltExpiresAt !== null && nowSeconds < row.paymentBuiltExpiresAt) return "confirming";
  }
  return row.status as CashOutState;
}

function toView(row: CashOutRow, extras: { stale?: boolean; now?: number } = {}): CashOutView {
  const nowSeconds = extras.now ?? Math.floor(Date.now() / 1000);
  const status = effectiveCashOutStatus(row, nowSeconds);
  return {
    id: row.id,
    status,
    statusLabel: STATUS_LABELS[status] ?? "Waiting for your transfer",
    amount: { amount: row.amount, asset: "USDC" },
    fiat: { amount: row.fiatAmount, currency: row.fiatCurrency },
    anchorTransactionId: row.anchorTransactionId,
    moreInfoUrl: row.moreInfoUrl ?? undefined,
    createdAt: row.createdAt,
    sentAt: row.sentAt ?? undefined,
    reason: row.reason ?? undefined,
    stale: extras.stale,
    needsReauth: row.needsReauth === 1 ? true : undefined,
  };
}

async function requireProvider(db: Db, walletAddress: string): Promise<void> {
  const profile = await getProviderProfileByWallet(db, walletAddress);
  if (!profile) {
    throw new NotAProviderError();
  }
}

function mapAnchorStatus(row: CashOutRow, anchorStatus: string): CashOutState {
  switch (anchorStatus) {
    case "completed":
      return "paid_out";
    case "error":
    case "expired":
    case "no_market":
    case "too_small":
    case "too_large":
    case "refunded":
      // The transfer already landed on chain: a later anchor expiry must not
      // hide the confirmed payment.
      return row.paymentTxHash ? "sent" : "failed";
    default:
      // Any state past the transfer's start means the payment was relayed;
      // before that, the row's own signature/transfer state still stands.
      return row.paymentTxHash ? "sent" : "waiting";
  }
}

async function limitsView(fetchImpl: AnchorFetchLike | undefined): Promise<CashOutLimitsView | undefined> {
  try {
    const [limits, quote] = await Promise.all([
      fetchSep6WithdrawLimits({ fetchImpl }),
      fetchIndicativePrice({ amount: "10000000" }, { fetchImpl }),
    ]);
    if (!limits.minAmount && !limits.maxAmount) {
      return undefined;
    }
    return { min: limits.minAmount, max: limits.maxAmount, currency: quote.fiat.currency };
  } catch {
    // The panel's balance still matters even when the anchor's limit text
    // is unavailable; the range check on start still fails closed below.
    return undefined;
  }
}

export async function getCashOutBalance(
  db: Db,
  walletAddress: string,
  deps: CashOutDeps = {},
): Promise<CashOutBalanceView> {
  await requireProvider(db, walletAddress);
  const usdc = await resolveUsdcAsset({ fetchImpl: deps.fetchImpl });
  const readBalance = deps.readBalance ?? defaultReadBalance;
  const { balance, hasTrustline } = await readBalance(walletAddress, usdc.code, usdc.issuer);
  return {
    balance,
    asset: usdc.code,
    hasTrustline,
    limits: await limitsView(deps.fetchImpl),
  };
}

/** The provider panel's anchor sign-in, same SEP-10 challenge/verify pair
 * the booking deposit uses -- provider-only, and never mixed with Pactly's
 * own JWT cache. */
export async function beginCashOutAnchorAuth(db: Db, walletAddress: string, deps: CashOutDeps = {}) {
  await requireProvider(db, walletAddress);
  return beginAnchorSep10(db, walletAddress, authDeps(deps));
}

export async function completeCashOutAnchorAuth(
  db: Db,
  walletAddress: string,
  signedXdr: string,
  deps: CashOutDeps = {},
): Promise<void> {
  await requireProvider(db, walletAddress);
  await completeAnchorSep10(db, walletAddress, signedXdr, authDeps(deps));
}

export interface StartCashOutResult {
  cashOutId: string;
  unsignedXdr: string;
}

export type StartCashOutResultOrIdentity =
  | StartCashOutResult
  | { needsIdentity: true; fields: Sep12Field[]; existing: Record<string, unknown> };

/** Issue #249: release cash-out envelopes whose time bounds have expired,
 * and refuse a new withdrawal while an earlier one could still confirm.
 * Runs before any anchor call so a provider cannot open a second transfer. */
async function releaseStaleCashOutEnvelopes(db: Db, walletAddress: string, nowSeconds: number): Promise<void> {
  const pending = await listUnconfirmedCashOutsForProvider(db, walletAddress);
  if (pending.some((row) => row.paymentBuiltExpiresAt !== null && nowSeconds < row.paymentBuiltExpiresAt)) {
    throw new PaymentConfirmingError(
      "An earlier cash-out transfer could still confirm on the network. Wait a few moments, then try again.",
    );
  }
  for (const row of pending) {
    await releaseCashOutBuiltHashSync(db, row.id, {
      updatedAt: nowSeconds,
      ...(row.status === "failed"
        ? {}
        : { status: "failed" as const, reason: "The transfer expired before it was sent." }),
    });
  }
}

/** Steps 5-15 of startCashOut, run once SEP-12 identity is approved.
 * Shared by startCashOut and submitCashOutIdentity so an approved identity
 * immediately resumes the cash-out (automatic resume on approval). */
async function startCashOutAfterIdentity(
  db: Db,
  walletAddress: string,
  amount: string,
  token: string,
  nowSeconds: number,
  deps: CashOutDeps,
): Promise<StartCashOutResult> {
  const quote = await fetchIndicativePrice({ amount }, { fetchImpl: deps.fetchImpl });
  const limits = await fetchSep6WithdrawLimits({ fetchImpl: deps.fetchImpl });
  const fiatMinor = fiatToMinor(quote.fiat.amount);
  const minMinor = limits.minAmount ? fiatToMinor(limits.minAmount) : undefined;
  const maxMinor = limits.maxAmount ? fiatToMinor(limits.maxAmount) : undefined;
  if (
    fiatMinor !== undefined &&
    ((minMinor !== undefined && fiatMinor < minMinor) || (maxMinor !== undefined && fiatMinor > maxMinor))
  ) {
    throw new AmountOutOfRangeError(limits.minAmount ?? "0", limits.maxAmount ?? "—", quote.fiat.currency);
  }

  const usdc = await resolveUsdcAsset({ fetchImpl: deps.fetchImpl });
  const readBalance = deps.readBalance ?? defaultReadBalance;
  const wallet = await readBalance(walletAddress, usdc.code, usdc.issuer);
  if (!wallet.hasTrustline || BigInt(wallet.balance) < BigInt(amount)) {
    throw new InsufficientBalanceError();
  }

  const opened = await openSep6Withdraw(
    {
      token,
      account: walletAddress,
      amount: smallestUnitToStellarAmount(amount),
      type: "bank_account",
    },
    { fetchImpl: deps.fetchImpl },
  );

  const built = await buildBalancePaymentTransaction(
    {
      sourceAddress: walletAddress,
      destinationAddress: opened.accountId,
      assetCode: usdc.code,
      assetIssuer: usdc.issuer,
      amount,
      memo: opened.memo ? { type: opened.memoType === "text" ? "text" : "id", value: opened.memo } : undefined,
    },
    deps.buildPayment ?? {},
  );

  const id = crypto.randomUUID();
  auditedTransaction(db, (tx) => {
    insertCashOutSync(tx, {
      id,
      providerWalletAddress: walletAddress,
      anchorTransactionId: opened.id,
      treasuryAccount: opened.accountId,
      memo: opened.memo,
      memoType: opened.memoType,
      amount,
      fiatAmount: quote.fiat.amount,
      fiatCurrency: quote.fiat.currency,
      anchorStatus: opened.status,
      status: "awaiting_signature",
      moreInfoUrl: opened.moreInfoUrl,
      paymentBuiltHash: built.txHash,
      paymentBuiltExpiresAt: nowSeconds + PAYMENT_TIMEOUT_SECONDS,
      createdAt: nowSeconds,
      updatedAt: nowSeconds,
    });
    appendAuditEntrySync(tx, {
      actorWallet: walletAddress,
      role: "provider",
      action: "build.cash-out",
      target: { type: "cash-out", id },
      txHash: built.txHash,
      detail: { amount, asset: usdc.code },
    });
  });

  return { cashOutId: id, unsignedXdr: built.unsignedXdr };
}

export async function startCashOut(
  db: Db,
  walletAddress: string,
  amount: string,
  deps: CashOutDeps = {},
): Promise<StartCashOutResultOrIdentity> {
  await requireProvider(db, walletAddress);
  if (!/^\d+$/.test(amount)) {
    throw new InvalidCashOutAmountError("Enter the amount as a whole number of USDC.");
  }
  const amountUnits = BigInt(amount);
  if (amountUnits <= 0n) {
    throw new InvalidCashOutAmountError("Enter an amount greater than zero.");
  }

  const nowMs = deps.now?.() ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  await releaseStaleCashOutEnvelopes(db, walletAddress, nowSeconds);
  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));

  // Issue #258: only an ACCEPTED customer may start a withdrawal. The anchor
  // client performs the sandbox's minimal registration, but PENDING,
  // PROCESSING, REJECTED and unknown statuses never proceed.
  try {
    await ensureSep12Approved({ token, account: walletAddress }, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    if (error instanceof Sep12NeedsInfoError) {
      return { needsIdentity: true, fields: error.fields, existing: error.existing };
    }
    throw error;
  }

  return startCashOutAfterIdentity(db, walletAddress, amount, token, nowSeconds, deps);
}

/** Issue #258: submits SEP-12 identity field values for a cash-out and,
 * once the anchor approves them, proceeds to start the cash-out
 * (automatic resume on approval). If the anchor still needs information,
 * returns the updated field set so the client can correct and resubmit.
 */
export async function submitCashOutIdentity(
  db: Db,
  walletAddress: string,
  amount: string,
  fields: Record<string, string>,
  deps: CashOutDeps = {},
): Promise<StartCashOutResultOrIdentity> {
  await requireProvider(db, walletAddress);
  if (!/^\d+$/.test(amount)) {
    throw new InvalidCashOutAmountError("Enter the amount as a whole number of USDC.");
  }
  const amountUnits = BigInt(amount);
  if (amountUnits <= 0n) {
    throw new InvalidCashOutAmountError("Enter an amount greater than zero.");
  }

  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  await releaseStaleCashOutEnvelopes(db, walletAddress, nowSeconds);
  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));
  await submitCustomerFields({ token, account: walletAddress, fields }, { fetchImpl: deps.fetchImpl });

  // Re-check: only ACCEPTED resumes the cash-out. NEEDS_INFO returns the
  // updated form; PENDING/PROCESSING/REJECTED/unknown never open a withdrawal.
  try {
    await ensureSep12Approved({ token, account: walletAddress }, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    if (error instanceof Sep12NeedsInfoError) {
      return { needsIdentity: true, fields: error.fields, existing: error.existing };
    }
    throw error;
  }

  return startCashOutAfterIdentity(db, walletAddress, amount, token, nowSeconds, deps);
}

/** Records the signed payment as sent only after the network confirms it. */
export async function submitCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  signedXdr: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  if (!row.paymentBuiltHash) {
    throw new XdrMismatchError();
  }
  let hash: string;
  try {
    const tx = TransactionBuilder.fromXDR(signedXdr, config.stellarNetworkPassphrase);
    hash = Buffer.from(tx.hash()).toString("hex").toLowerCase();
  } catch {
    throw new XdrMismatchError();
  }
  if (hash !== row.paymentBuiltHash.toLowerCase()) {
    throw new XdrMismatchError();
  }

  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  recordCashOutPaymentSubmittedSync(db, id, nowSeconds);
  let submitted: Awaited<ReturnType<typeof submitBalancePaymentTransaction>>;
  try {
    submitted = await submitBalancePaymentTransaction(signedXdr, deps.submitPayment ?? {});
  } catch (error) {
    if (error instanceof PaymentFailedError) {
      releaseCashOutBuiltHashSync(db, id, {
        updatedAt: nowSeconds,
        status: "failed",
        reason: "The cash-out payment was not accepted.",
      });
    }
    throw error;
  }
  let changed = false;
  auditedTransaction(db, (tx) => {
    changed = markCashOutSentSync(tx, id, submitted.txHash, nowSeconds);
    if (changed) {
      appendAuditEntrySync(tx, {
        actorWallet: walletAddress,
        role: "provider",
        action: "cash-out.sent",
        target: { type: "cash-out", id },
        txHash: submitted.txHash,
        detail: { amount: row.amount },
      });
    }
  });
  const fresh = await getCashOutById(db, id);
  return toView(fresh ?? row, { now: nowSeconds });
}

/** Issue #249: looks one built-but-unconfirmed cash-out transfer up on the
 * ledger, verifies its operations, and marks it sent exactly once. Also
 * handles an anchor transaction that expired before the transfer confirmed:
 * a confirmed on-chain transfer still becomes `"sent"`. */
export async function reconcileCashOutPayment(
  db: Db,
  id: string,
  deps: ReconcilePaymentDeps = {},
): Promise<PaymentReconcileOutcome> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const log = deps.log ?? ((message: string) => console.error(message));
  const row = await getCashOutById(db, id);
  if (!row || !row.paymentBuiltHash || row.paymentTxHash || row.status === "paid_out") return "none";
  const builtHash = row.paymentBuiltHash;

  let response;
  try {
    response = await lookupPaymentTransaction(builtHash, { ...(deps.getTransaction ? { getTransaction: deps.getTransaction } : {}) });
  } catch (error) {
    log(
      `[cash-out] lookup for ${id} (tx ${builtHash}) failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "unavailable";
  }

  if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
    auditedTransaction(db, (tx) => {
      releaseCashOutBuiltHashSync(tx, id, {
        updatedAt: now,
        status: "failed",
        reason: "The transfer failed on the Stellar network.",
      });
    });
    return "failed";
  }
  if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    if (row.paymentBuiltExpiresAt === null || now >= row.paymentBuiltExpiresAt) {
      auditedTransaction(db, (tx) => {
        releaseCashOutBuiltHashSync(tx, id, {
          updatedAt: now,
          ...(row.status === "failed"
            ? {}
            : { status: "failed" as const, reason: "The transfer wasn't found on the network before it expired." }),
        });
      });
      return "released";
    }
    return "pending";
  }

  let usdc: UsdcAsset;
  try {
    usdc = await (deps.resolveUsdcAsset ?? ((options) => resolveUsdcAsset({ fetchImpl: options?.fetchImpl ?? deps.fetchImpl })))();
  } catch (error) {
    log(
      `[cash-out] could not resolve USDC to verify ${id} (tx ${builtHash}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return "unavailable";
  }
  const matches = verifyPaymentTransactionOperations(response, {
    sourceAddress: row.providerWalletAddress,
    destinationAddress: row.treasuryAccount,
    assetCode: usdc.code,
    assetIssuer: usdc.issuer,
    amount: row.amount,
  });
  if (!matches) {
    log(
      `[cash-out] ${id} tx ${builtHash} confirmed with operations that do not match the built transfer; not marking sent`,
    );
    return "mismatch";
  }

  let changed = false;
  auditedTransaction(db, (tx) => {
    changed = markCashOutSentSync(tx, id, builtHash, now);
    if (changed) {
      appendAuditEntrySync(tx, {
        actorWallet: null,
        role: "system",
        action: "cash-out.sent",
        target: { type: "cash-out", id },
        txHash: builtHash,
        detail: { amount: row.amount, asset: usdc.code },
      });
    }
  });
  return changed ? "confirmed" : "already_settled";
}

/** Polls the anchor; an unreachable anchor leaves the last known status and
 * marks the view stale rather than losing the row's state. */
export async function pollCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  if (row.status === "paid_out" || row.status === "awaiting_signature") {
    return toView(row, { now: Math.floor((deps.now?.() ?? Date.now()) / 1000) });
  }

  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));
  try {
    const tx = await fetchSep6Transaction(row.anchorTransactionId, token, { fetchImpl: deps.fetchImpl });
    const status = mapAnchorStatus(row, tx.status);
    const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
    auditedTransaction(db, (dbTx) => {
      updateCashOutSync(dbTx, id, {
        anchorStatus: tx.status,
        status,
        reason: status === "failed" ? (tx.message ?? "The payout did not go through.") : null,
        moreInfoUrl: tx.moreInfoUrl ?? row.moreInfoUrl,
        updatedAt: nowSeconds,
      });
      if (status !== row.status && (status === "paid_out" || status === "failed")) {
        appendAuditEntrySync(dbTx, {
          actorWallet: null,
          role: "system",
          action: `cash-out.${status}`,
          target: { type: "cash-out", id },
          txHash: row.paymentTxHash ?? undefined,
          detail: { amount: row.amount },
        });
      }
    });
    const fresh = await getCashOutById(db, id);
    return toView(fresh ?? row, { now: nowSeconds });
  } catch (error) {
    if (error instanceof AnchorAuthRequiredError) {
      throw error;
    }
    return toView(row, { stale: true, now: Math.floor((deps.now?.() ?? Date.now()) / 1000) });
  }
}

export async function getCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  return toView(row, { now: Math.floor((deps.now?.() ?? Date.now()) / 1000) });
}

export async function listCashOuts(db: Db, walletAddress: string): Promise<CashOutView[]> {
  await requireProvider(db, walletAddress);
  const rows = await listCashOutsForProvider(db, walletAddress);
  const now = Math.floor(Date.now() / 1000);
  return rows.map((row) => toView(row, { now }));
}

