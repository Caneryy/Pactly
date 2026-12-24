/**
 * Issue #257: strict-receive path payments for covering a booking's missing
 * USDC balance.
 *
 * When a client's balance is larger than the USDC they can lock directly,
 * the anchor's Horizon server can be searched with a *strict-receive* path
 * query: "what do I need to send so the destination receives exactly this
 * much USDC?" The answer is a chain of offers (a path) converting an asset
 * the client already holds into USDC, plus a `sourceAmount` -- the most the
 * client will be debited.
 *
 * This module builds a `pathPaymentStrictReceive` transaction from the
 * client's account to itself (a self-directed conversion: the client sends
 * the source asset and receives USDC into their own account) with a
 * slippage-adjusted `sendMax`. Every amount is an integer string in
 * smallest units end to end (AD-7), matching `payments/stellar.ts`'s own
 * discipline.
 *
 * Like every other module in this workspace, every network access is an
 * injectable, overridable function defaulting to the real implementation --
 * a test that overrides every stage never touches Horizon or Soroban RPC.
 * This module never signs anything; it only builds unsigned XDR.
 */

import { Account, Asset, BASE_FEE, Horizon, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { PaymentUnavailableError } from "./errors.js";

const SMALLEST_UNIT_DECIMALS = 7;
/** 0.5% -- the most a path may move between quote and submit before the
 * quote is treated as stale and a re-quote is required. */
const DEFAULT_SLIPPAGE_BPS = 50;
/** The unsigned payment's own timeout -- 5 minutes, per the spec's own
 * "Always" rule (mirrors `payments/stellar.ts`'s own ceiling). */
const PAYMENT_TIMEOUT_SECONDS = 5 * 60;

/** A discovered strict-receive path: what the source will be debited (at
 * most), what the destination receives (exactly), and the offers between
 * them. */
export interface DiscoveredPath {
  /** Integer string, smallest units -- the most the source account is
   * debited for this path (Horizon's own `source_amount`). */
  sourceAmount: string;
  /** Integer string, smallest units -- the exact destination amount the
   * path delivers (Horizon's own `destination_amount`). */
  destinationAmount: string;
  /** The intermediate conversion assets (excluding source and destination),
   * in order. */
  path: Asset[];
}

/** The quoted swap a client can act on: the path to convert an asset they
 * hold into USDC, the most they will send, and when the quote expires. */
export interface SwapQuote {
  /** The asset the client sends (e.g. native XLM or a token they hold). */
  sourceAsset: Asset;
  /** Always USDC -- the asset the client receives. */
  destinationAsset: Asset;
  /** Integer string, smallest units (AD-7) -- the exact USDC the path
   * delivers, equal to the booking's missing balance. */
  destinationAmount: string;
  /** Integer string, smallest units (AD-7) -- the most the client is
   * debited, `sourceAmount` padded by the slippage ceiling. A path is
   * "stale" once the market could have moved more than this. */
  maxSendAmount: string;
  /** The intermediate conversion assets (excluding source and destination). */
  path: Asset[];
  /** Epoch seconds after which this quote must be re-quoted. */
  expiresAt: number;
}

/** How stale a quote may be before a re-quote is required. */
export interface SwapQuoteOptions {
  /** Basis points (10000 = 100%). Defaults to {@link DEFAULT_SLIPPAGE_BPS}. */
  slippageBps?: number;
  /** Epoch seconds the quote is valid for. Defaults to five minutes. */
  ttlSeconds?: number;
}

/** The shape of a Horizon strict-receive path search result -- kept as a
 * plain interface so this module never depends on the SDK's internal paging
 * shape. */
export interface StrictReceivePathResponse {
  records: DiscoveredPath[];
}

/** A strict-receive path search. Injected so a test never reaches Horizon. */
export interface SwapPathFinder {
  (
    request: {
      /** Assets the source account may send (includes native XLM and any
       * trustlines it holds). */
      sourceAssets: Asset[];
      /** The asset the destination must receive -- USDC. */
      destinationAsset: Asset;
      /** Integer string, smallest units -- the exact USDC amount needed. */
      destinationAmount: string;
    },
  ): Promise<StrictReceivePathResponse>;
}

function defaultPathFinder(): SwapPathFinder {
  const server = new Horizon.Server(config.sorobanRpcUrl);
  return async (request) => {
    const builder = server.strictReceivePaths(
      request.sourceAssets,
      request.destinationAsset,
      request.destinationAmount,
    );
    const page = await builder.call();
    return {
      records: page.records.map((record) => ({
        sourceAmount: record.source_amount,
        destinationAmount: record.destination_amount,
        path: record.path.map((hop) =>
          hop.asset_type === "native" ? Asset.native() : new Asset(hop.asset_code, hop.asset_issuer),
        ),
      })),
    };
  };
}

function defaultGetAccount(publicKey: string): Promise<Account> {
  return new rpc.Server(config.sorobanRpcUrl).getAccount(publicKey);
}

/** Converts an AD-7 integer smallest-unit string into Stellar's decimal
 * amount, exact string arithmetic (never a float). Mirrors
 * `payments/stellar.ts`'s own `smallestUnitToStellarAmount`. */
function swapSmallestUnitToStellarAmount(amount: string): string {
  if (!/^\d+$/.test(amount)) {
    throw new TypeError(`amount must be a non-negative integer string, got "${amount}"`);
  }
  const value = BigInt(amount);
  const divisor = 10n ** BigInt(SMALLEST_UNIT_DECIMALS);
  const whole = value / divisor;
  const fraction = (value % divisor).toString().padStart(SMALLEST_UNIT_DECIMALS, "0");
  return `${whole}.${fraction}`;
}

/** Rounds an integer string up by `slippageBps` basis points, exact
 * integer arithmetic. `maxSendAmount = ceil(sourceAmount * (1 + bps/10000))`. */
export function applySlippage(sourceAmount: string, slippageBps: number): string {
  const value = BigInt(sourceAmount);
  const numerator = value * BigInt(10_000 + slippageBps);
  const denominator = 10_000n;
  // ceil division: (numerator + denominator - 1) / denominator
  const rounded = (numerator + denominator - 1n) / denominator;
  return rounded.toString();
}

/** Builds the unsigned strict-receive path payment transaction: one
 * `Operation.pathPaymentStrictReceive` from the client's account to itself,
 * debited at most `maxSendAmount` of `sendAsset` and credited exactly
 * `destAmount` of USDC, with a base fee and a 5-minute timeout. Never signs
 * it.
 *
 * `quote.maxSendAmount` is used as `sendMax`; if the path has gone stale
 * (the market moved more than the slippage ceiling) the caller should
 * re-quote before signing.
 */
export async function buildSwapTransaction(
  input: {
    /** The booking's own client wallet (G...) -- the payment's source and
     * destination (a self-directed conversion into USDC). */
    sourceAddress: string;
    /** The asset the client sends. */
    sendAsset: Asset;
    /** Always USDC -- the asset the client receives. */
    destAsset: Asset;
    /** Integer string, smallest units (AD-7) -- the exact USDC needed. */
    destAmount: string;
    /** The quoted path and its slippage-padded max send amount. */
    quote: SwapQuote;
  },
  deps: {
    /** Overrides how the source account (and its sequence number) is loaded
     * -- defaults to the real Soroban RPC call. */
    getAccount?: (publicKey: string) => Promise<Account>;
  } = {},
): Promise<{ unsignedXdr: string; txHash: string; maxSendAmount: string }> {
  const getAccount = deps.getAccount ?? defaultGetAccount;
  // Validate amounts before touching the network -- a malformed amount is a
  // data-integrity failure that retrying would never help (mirrors
  // `payments/stellar.ts`'s own ordering).
  const sendMax = swapSmallestUnitToStellarAmount(input.quote.maxSendAmount);
  const destAmount = swapSmallestUnitToStellarAmount(input.destAmount);
  const sourceAccount = await getAccount(input.sourceAddress);

  const builder = new TransactionBuilder(sourceAccount, { fee: BASE_FEE, networkPassphrase: config.stellarNetworkPassphrase })
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: input.sendAsset,
        sendMax,
        destination: input.sourceAddress,
        destAsset: input.destAsset,
        destAmount,
        path: input.quote.path,
      }),
    )
    .setTimeout(PAYMENT_TIMEOUT_SECONDS);

  const tx = builder.build();
  return {
    unsignedXdr: tx.toXDR(),
    txHash: Buffer.from(tx.hash()).toString("hex").toLowerCase(),
    maxSendAmount: input.quote.maxSendAmount,
  };
}

/** Picks the best discovered path: the lowest `sourceAmount` that still
 * delivers `destinationAmount`, favouring shorter paths on ties. Returns
 * `undefined` when no path exists (the anchor has no route for this pair). */
export function pickBestPath(paths: DiscoveredPath[], destinationAmount: string): DiscoveredPath | undefined {
  if (paths.length === 0) {
    return undefined;
  }
  const byAmount = [...paths].sort((a, b) => {
    const aAmount = BigInt(a.sourceAmount);
    const bAmount = BigInt(b.sourceAmount);
    if (aAmount < bAmount) return -1;
    if (aAmount > bAmount) return 1;
    // Tie-break: fewer hops first.
    return a.path.length - b.path.length;
  });
  return byAmount[0];
}

/** Quotes a swap: discovers convertibles via strict-receive path search and
 * pads the chosen path's `sourceAmount` by the slippage ceiling into
 * `maxSendAmount`. Rejects clearly unusable paths (a zero or negative
 * source amount never replaces a usable one). */
export async function quoteSwap(
  finder: SwapPathFinder,
  request: {
    sourceAssets: Asset[];
    destinationAsset: Asset;
    destinationAmount: string;
  },
  options: SwapQuoteOptions = {},
): Promise<SwapQuote | undefined> {
  const slippageBps = options.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const ttlSeconds = options.ttlSeconds ?? PAYMENT_TIMEOUT_SECONDS;
  const nowSeconds = Math.floor(Date.now() / 1000);

  let response: StrictReceivePathResponse;
  try {
    response = await finder(request);
  } catch {
    // Horizon unreachable or the search itself failed: no quote.
    return undefined;
  }

  const usable = response.records.filter((path) => {
    const amount = BigInt(path.sourceAmount);
    return amount > 0n && path.destinationAmount === request.destinationAmount;
  });
  if (usable.length === 0) {
    return undefined;
  }

  const best = pickBestPath(usable, request.destinationAmount);
  if (!best) {
    return undefined;
  }

  return {
    sourceAsset: request.sourceAssets[0] ?? request.destinationAsset,
    destinationAsset: request.destinationAsset,
    destinationAmount: best.destinationAmount,
    maxSendAmount: applySlippage(best.sourceAmount, slippageBps),
    path: best.path,
    expiresAt: nowSeconds + ttlSeconds,
  };
}

export { defaultGetAccount, defaultPathFinder };
