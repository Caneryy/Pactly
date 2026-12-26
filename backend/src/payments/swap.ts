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
 * discipline. Horizon's decimal amounts are converted at the boundary; a
 * malformed decimal is skipped, never parsed with an unguarded `BigInt()`.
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
/** Stellar's base reserve per ledger-entry slot: 0.5 XLM in stroops. */
export const BASE_RESERVE_STROOPS = 5_000_000n;

/** A discovered strict-receive path: what the source will be debited (at
 * most), what the destination receives (exactly), and the offers between
 * them. */
export interface DiscoveredPath {
  /** Integer string, smallest units -- the most the source account is
   * debited for this path (Horizon's own `source_amount`, converted from
   * its decimal string). */
  sourceAmount: string;
  /** Integer string, smallest units -- the exact destination amount the
   * path delivers (Horizon's own `destination_amount`, converted from its
   * decimal string). */
  destinationAmount: string;
  /** The intermediate conversion assets (excluding source and destination),
   * in order. */
  path: Asset[];
  /** The asset the source account sends for this path (Horizon's own
   * `source_asset_*` fields). Optional so a hand-written test fixture that
   * only lists one source asset keeps working; when multiple source assets
   * are searched the record must name its own source asset. */
  sourceAsset?: Asset;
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
  /** Integer string, smallest units (AD-7) -- the exact source amount
   * Horizon quoted before slippage padding. */
  sourceAmount: string;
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

/** A Horizon path-search record, structurally -- only the fields this
 * module reads. Amounts arrive as decimal strings. */
interface HorizonPathRecord {
  source_asset_type?: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  source_amount?: unknown;
  destination_amount?: unknown;
  path?: Array<{ asset_type?: string; asset_code?: string; asset_issuer?: string }>;
}

/** One Horizon balance line, structurally. */
export interface HorizonAccountBalance {
  asset_type?: string;
  balance?: string;
  asset_code?: string;
  asset_issuer?: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
}

/** The parts of a Horizon account response the spendable-balance
 * calculation reads. */
export interface HorizonAccountBalances {
  subentry_count?: number;
  num_sponsoring?: number;
  num_sponsored?: number;
  balances?: HorizonAccountBalance[];
}

/** One asset the account holds, with the amount it can safely spend. */
export interface SpendableAssetBalance {
  asset: Asset;
  /** Total balance in smallest units (AD-7 integer string). */
  total: string;
  /** Amount free to send after reserve and open-offer (selling) liabilities
   * are kept back, in smallest units. Never negative. */
  available: string;
}

/** A stable map key for an asset: `native` or `CODE:ISSUER`. */
export function assetKey(asset: Asset): string {
  return asset.isNative() ? "native" : `${asset.code}:${asset.issuer}`;
}

function sameAsset(a: Asset, b: Asset): boolean {
  return assetKey(a) === assetKey(b);
}

function assetFromHorizonParts(
  type: string | undefined,
  code: string | undefined,
  issuer: string | undefined,
): Asset | undefined {
  if (type === "native") {
    return Asset.native();
  }
  if (typeof code !== "string" || code.trim() === "" || typeof issuer !== "string" || issuer.trim() === "") {
    return undefined;
  }
  try {
    return new Asset(code.trim(), issuer.trim());
  } catch {
    return undefined;
  }
}

/** Converts a Horizon decimal amount string into an AD-7 integer string.
 * Returns `undefined` for anything malformed or with more than seven
 * decimal places -- never throws, so malformed network data cannot become a
 * `BigInt()` syntax error. */
export function decimalToSmallestUnit(decimal: unknown): string | undefined {
  if (typeof decimal !== "string") {
    return undefined;
  }
  const match = /^(\d+)(?:\.(\d+))?$/.exec(decimal.trim());
  if (!match) {
    return undefined;
  }
  const fraction = match[2] ?? "";
  if (fraction.length > SMALLEST_UNIT_DECIMALS) {
    return undefined;
  }
  const whole = BigInt(match[1] as string);
  const units = whole * 10n ** BigInt(SMALLEST_UNIT_DECIMALS) + BigInt(fraction.padEnd(SMALLEST_UNIT_DECIMALS, "0"));
  return units.toString();
}

/** Converts an AD-7 integer smallest-unit string into Stellar's decimal
 * amount, exact string arithmetic (never a float). Mirrors
 * `payments/stellar.ts`'s own `smallestUnitToStellarAmount`. Throws
 * `TypeError` on a non-integer amount -- a data-integrity failure. */
export function smallestUnitToStellarAmount(amount: string): string {
  if (!/^\d+$/.test(amount)) {
    throw new TypeError(`amount must be a non-negative integer string, got "${amount}"`);
  }
  const value = BigInt(amount);
  const divisor = 10n ** BigInt(SMALLEST_UNIT_DECIMALS);
  const whole = value / divisor;
  const fraction = (value % divisor).toString().padStart(SMALLEST_UNIT_DECIMALS, "0");
  return `${whole}.${fraction}`;
}

/** Parses an integer amount string into a BigInt, or `undefined` when it is
 * not a non-negative integer string. Never throws. */
function parseIntegerAmount(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return undefined;
  }
  return BigInt(value);
}

/** The Horizon server URL the default path finder uses: `config.horizonUrl`,
 * never `config.sorobanRpcUrl` (which is an RPC endpoint, not Horizon). */
export function defaultPathFinderHorizonUrl(): string {
  return config.horizonUrl;
}

/** Loads a Horizon account's balances via the configured Horizon server. */
export function defaultLoadHorizonAccount(publicKey: string): Promise<HorizonAccountBalances> {
  return new Horizon.Server(config.horizonUrl).loadAccount(publicKey);
}

export function defaultPathFinder(deps: { server?: Pick<Horizon.Server, "strictReceivePaths"> } = {}): SwapPathFinder {
  const server = deps.server ?? new Horizon.Server(config.horizonUrl);
  return async (request) => {
    // Horizon expects decimal units, not the integer smallest-unit string
    // used everywhere inside Pactly.
    const destinationAmount = smallestUnitToStellarAmount(request.destinationAmount);
    const builder = server.strictReceivePaths(
      request.sourceAssets,
      request.destinationAsset,
      destinationAmount,
    );
    const page = await builder.call();
    const rawRecords = (page as unknown as { records?: unknown[] }).records;
    if (!Array.isArray(rawRecords)) {
      return { records: [] };
    }
    const records: DiscoveredPath[] = [];
    for (const rawRecord of rawRecords) {
      const record = rawRecord as HorizonPathRecord;
      const sourceAmount = decimalToSmallestUnit(record.source_amount);
      const recordDestinationAmount = decimalToSmallestUnit(record.destination_amount);
      if (sourceAmount === undefined || recordDestinationAmount === undefined) {
        // Malformed network data: skip this record instead of throwing
        // `BigInt()` syntax errors at the route.
        continue;
      }
      const path: Asset[] = [];
      let valid = true;
      for (const hop of record.path ?? []) {
        const asset = assetFromHorizonParts(hop.asset_type, hop.asset_code, hop.asset_issuer);
        if (!asset) {
          valid = false;
          break;
        }
        path.push(asset);
      }
      if (!valid) {
        continue;
      }
      const sourceAsset = assetFromHorizonParts(
        record.source_asset_type,
        record.source_asset_code,
        record.source_asset_issuer,
      );
      records.push({
        sourceAmount,
        destinationAmount: recordDestinationAmount,
        path,
        ...(sourceAsset ? { sourceAsset } : {}),
      });
    }
    return { records };
  };
}

function defaultGetAccount(publicKey: string): Promise<Account> {
  return new rpc.Server(config.sorobanRpcUrl).getAccount(publicKey);
}

/** Rounds an integer string up by `slippageBps` basis points, exact
 * integer arithmetic. `maxSendAmount = ceil(sourceAmount * (1 + bps/10000))`. */
export function applySlippage(sourceAmount: string, slippageBps: number): string {
  const value = parseIntegerAmount(sourceAmount);
  if (value === undefined) {
    throw new TypeError(`amount must be a non-negative integer string, got "${sourceAmount}"`);
  }
  const numerator = value * BigInt(10_000 + slippageBps);
  const denominator = 10_000n;
  // ceil division: (numerator + denominator - 1) / denominator
  const rounded = (numerator + denominator - 1n) / denominator;
  return rounded.toString();
}

/** The native XLM minimum reserve an account must keep: `(2 + subentries +
 * sponsoring - sponsored) * base reserve`, clamped at zero. Sponsored
 * accounts can therefore keep zero XLM. Open offers count as subentries and
 * raise the reserve. */
export function minimumNativeReserveStroops(account: HorizonAccountBalances): bigint {
  const subentries =
    BigInt(account.subentry_count ?? 0) +
    BigInt(account.num_sponsoring ?? 0) -
    BigInt(account.num_sponsored ?? 0);
  const slots = 2n + subentries;
  return (slots > 0n ? slots : 0n) * BASE_RESERVE_STROOPS;
}

/** Reads a Horizon account and returns each held asset's total balance and
 * the amount that can actually be sent: native XLM keeps its minimum reserve
 * back; every asset subtracts open-offer `selling_liabilities`. The
 * balance kept for the minimum reserve is never offered for conversion. */
export function spendableBalances(account: HorizonAccountBalances): SpendableAssetBalance[] {
  const result: SpendableAssetBalance[] = [];
  const minReserve = minimumNativeReserveStroops(account);
  for (const line of account.balances ?? []) {
    const isNative = line.asset_type === "native" || (!line.asset_code && !line.asset_issuer);
    const total = decimalToSmallestUnit(line.balance ?? "0");
    if (total === undefined) {
      continue;
    }
    const sellingLiabilities = decimalToSmallestUnit(line.selling_liabilities ?? "0");
    if (sellingLiabilities === undefined) {
      continue;
    }
    let asset: Asset;
    if (isNative) {
      asset = Asset.native();
    } else {
      const parsed = assetFromHorizonParts(undefined, line.asset_code, line.asset_issuer);
      if (!parsed) {
        continue;
      }
      asset = parsed;
    }
    const totalUnits = BigInt(total);
    const lockedUnits = BigInt(sellingLiabilities) + (isNative ? minReserve : 0n);
    const availableUnits = totalUnits > lockedUnits ? totalUnits - lockedUnits : 0n;
    result.push({
      asset,
      total: totalUnits.toString(),
      available: availableUnits.toString(),
    });
  }
  return result;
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
  const sendMax = smallestUnitToStellarAmount(input.quote.maxSendAmount);
  const destAmount = smallestUnitToStellarAmount(input.destAmount);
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
 * `undefined` when no path exists (the anchor has no route for this pair).
 * Malformed amounts are ignored, never passed to `BigInt()`. */
export function pickBestPath(paths: DiscoveredPath[], destinationAmount: string): DiscoveredPath | undefined {
  if (paths.length === 0) {
    return undefined;
  }
  const valid = paths.filter((path) => {
    const source = parseIntegerAmount(path.sourceAmount);
    const destination = parseIntegerAmount(path.destinationAmount);
    const expected = parseIntegerAmount(destinationAmount);
    return source !== undefined && destination !== undefined && expected !== undefined && destination === expected;
  });
  if (valid.length === 0) {
    return undefined;
  }
  const byAmount = [...valid].sort((a, b) => {
    const aAmount = BigInt(a.sourceAmount);
    const bAmount = BigInt(b.sourceAmount);
    if (aAmount < bAmount) return -1;
    if (aAmount > bAmount) return 1;
    // Tie-break: fewer hops first.
    return a.path.length - b.path.length;
  });
  return byAmount[0];
}

function resolvePathSourceAsset(path: DiscoveredPath, sourceAssets: Asset[]): Asset | undefined {
  if (path.sourceAsset) {
    return sourceAssets.find((asset) => sameAsset(asset, path.sourceAsset!)) ?? path.sourceAsset;
  }
  if (sourceAssets.length === 1) {
    return sourceAssets[0];
  }
  return undefined;
}

/** Quotes a swap: discovers convertibles via strict-receive path search and
 * pads the chosen path's `sourceAmount` by the slippage ceiling into
 * `maxSendAmount`. The source asset is the one the chosen path was quoted
 * for -- never hardcoded to `sourceAssets[0]`. When `availableBalances` is
 * supplied, paths whose slippage-padded send amount exceeds the spendable
 * (reserve/open-offer adjusted) balance are dropped. Rejects clearly
 * unusable paths (a zero or negative source amount, a wrong destination
 * amount, or a malformed amount never replaces a usable one). */
export async function quoteSwap(
  finder: SwapPathFinder,
  request: {
    sourceAssets: Asset[];
    destinationAsset: Asset;
    destinationAmount: string;
    /** Optional spendable balance per asset key (see {@link assetKey}). */
    availableBalances?: Record<string, string>;
  },
  options: SwapQuoteOptions = {},
): Promise<SwapQuote | undefined> {
  const slippageBps = options.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const ttlSeconds = options.ttlSeconds ?? PAYMENT_TIMEOUT_SECONDS;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expectedDestination = parseIntegerAmount(request.destinationAmount);
  if (expectedDestination === undefined || expectedDestination <= 0n) {
    return undefined;
  }

  let response: StrictReceivePathResponse;
  try {
    response = await finder(request);
  } catch {
    // Horizon unreachable or the search itself failed: no quote.
    return undefined;
  }

  const usable = response.records.filter((path) => {
    const sourceAmount = parseIntegerAmount(path.sourceAmount);
    const destinationAmount = parseIntegerAmount(path.destinationAmount);
    if (sourceAmount === undefined || destinationAmount === undefined) {
      return false;
    }
    if (sourceAmount <= 0n || destinationAmount !== expectedDestination) {
      return false;
    }
    const sourceAsset = resolvePathSourceAsset(path, request.sourceAssets);
    if (!sourceAsset) {
      return false;
    }
    if (request.availableBalances) {
      const available = request.availableBalances[assetKey(sourceAsset)];
      if (available !== undefined) {
        const availableUnits = parseIntegerAmount(available);
        if (availableUnits === undefined) {
          return false;
        }
        const maxSend = BigInt(applySlippage(sourceAmount.toString(), slippageBps));
        if (maxSend > availableUnits) {
          return false;
        }
      }
    }
    return true;
  });
  if (usable.length === 0) {
    return undefined;
  }

  const best = pickBestPath(usable, request.destinationAmount);
  if (!best) {
    return undefined;
  }
  const sourceAsset = resolvePathSourceAsset(best, request.sourceAssets);
  if (!sourceAsset) {
    return undefined;
  }

  return {
    sourceAsset,
    destinationAsset: request.destinationAsset,
    destinationAmount: best.destinationAmount,
    sourceAmount: best.sourceAmount,
    maxSendAmount: applySlippage(best.sourceAmount, slippageBps),
    path: best.path,
    expiresAt: nowSeconds + ttlSeconds,
  };
}

export { defaultGetAccount };
