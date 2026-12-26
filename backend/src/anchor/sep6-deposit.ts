/**
 * Story 2.4: the anchor's SEP-6 deposit client -- info (limits), open,
 * poll, and the sandbox-only simulate-bank-transfer. Everything about the
 * anchor comes from `stellar.toml` (AD-10). Status strings stay as the
 * anchor sent them; mapping to plain words is the service layer's job.
 */
import { config } from "../config.js";
import { AnchorDepositError, AnchorUnavailableError } from "./errors.js";
import {
  anchorReasonFromResponse,
  defaultAnchorFetch,
  tryReadJson,
  type AnchorFetchLike,
} from "./http.js";
import { discoverAnchorSepEndpoints } from "./stellar-toml.js";
import { resolveUsdcAsset } from "./usdc.js";
import type { AnchorCacheStore } from "../cache/store.js";

export type AnchorFetch = AnchorFetchLike;

export interface Sep6Limits {
  /** Advertised min in the on-chain asset's decimal units, if any. */
  minAmount?: string;
  /** Advertised max in the on-chain asset's decimal units, if any. */
  maxAmount?: string;
  assetCode: string;
}

export interface BankDetails {
  iban?: string;
  organization?: string;
  reference?: string;
  how?: string;
  extraMessage?: string;
}

export interface OpenSep6DepositParams {
  token: string;
  account: string;
  /** Decimal string in local currency (TRY, 2 decimal places). */
  amount: string;
  /** Booking id, sent as the anchor's memo/reference when it accepts one. */
  memo: string;
}

export interface OpenSep6DepositResult {
  id: string;
  bankDetails: BankDetails;
  moreInfoUrl?: string;
  expiresAt?: string;
  amountIn?: string;
}

export interface Sep6Transaction {
  id: string;
  status: string;
  message?: string;
  moreInfoUrl?: string;
  expiresAt?: string;
  amountIn?: string;
  amountOut?: string;
  amountFee?: string;
  amountInAsset?: string;
  amountOutAsset?: string;
  amountFeeAsset?: string;
  bankDetails: BankDetails;
}

/** Local-currency amounts use the anchor's usual two display decimals.
 * USDC amounts use Stellar's seven. A comma separator or extra fractional
 * digits is not a decimal this path will store or add. */
export const FIAT_AMOUNT_DECIMALS = 2;
export const USDC_AMOUNT_DECIMALS = 7;

/** Returns the trimmed decimal when `value` is a non-negative decimal with
 * at most `maxDecimals` fractional digits. Anything else, including a comma
 * separator, is `undefined` -- callers must not run arithmetic on it. */
export function validatedDecimalAmount(value: unknown, maxDecimals: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return undefined;
  const fraction = match[2] ?? "";
  if (fraction.length > maxDecimals) return undefined;
  return trimmed;
}

function optionalAsset(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export interface Sep6Options {
  fetchImpl?: AnchorFetchLike;
  /** DB-backed cache store for resolved SEP-6 transfer server and limits. */
  store?: AnchorCacheStore;
}

async function resolveTransferServer(
  fetchImpl: AnchorFetchLike,
  store?: AnchorCacheStore,
): Promise<{ transferServer: string; assetCode: string }> {
  const homeDomain = config.anchorHomeDomain;
  const limitsKey = `sep6:limits:${homeDomain}`;

  // Try the DB-backed store first for the resolved transfer server + asset code.
  if (store) {
    const lookup = store.lookup(limitsKey, Date.now());
    if (lookup && !lookup.stale) {
      const parsed = JSON.parse(lookup.value) as { transferServer: string; assetCode: string };
      return { transferServer: parsed.transferServer, assetCode: parsed.assetCode };
    }
  }

  let endpoints;
  let usdc;
  try {
    [endpoints, usdc] = await Promise.all([
      discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl),
      resolveUsdcAsset({ fetchImpl }),
    ]);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not resolve ${config.anchorHomeDomain}'s SEP-6 support: ${reason}`);
  }
  if (!endpoints.transferServer) {
    throw new AnchorUnavailableError(`${config.anchorHomeDomain}'s stellar.toml does not declare TRANSFER_SERVER`);
  }
  const result = { transferServer: endpoints.transferServer.replace(/\/$/, ""), assetCode: usdc.code };
  if (store) {
    store.store(limitsKey, JSON.stringify(result), 10 * 60_000, 24 * 60_000, Date.now());
  }
  return result;
}

function instructionValue(instructions: unknown, key: string): string | undefined {
  if (typeof instructions !== "object" || instructions === null) return undefined;
  const entry = (instructions as Record<string, unknown>)[key];
  if (typeof entry === "string" && entry.trim() !== "") return entry.trim();
  if (typeof entry === "object" && entry !== null) {
    const value = (entry as { value?: unknown }).value;
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function parseBankDetails(body: unknown): BankDetails {
  const root = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const how = typeof root.how === "string" ? root.how.trim() : undefined;
  const extra =
    typeof root.extra_info === "object" && root.extra_info !== null
      ? (root.extra_info as { message?: unknown }).message
      : undefined;
  const extraMessage = typeof extra === "string" && extra.trim() !== "" ? extra.trim() : undefined;
  const instructions = root.instructions;
  return {
    iban:
      instructionValue(instructions, "iban") ??
      instructionValue(instructions, "IBAN") ??
      instructionValue(instructions, "bank_account_number"),
    organization:
      instructionValue(instructions, "organization") ??
      instructionValue(instructions, "bank_name"),
    reference:
      instructionValue(instructions, "reference") ??
      instructionValue(instructions, "external_transfer_memo") ??
      instructionValue(instructions, "memo") ??
      (typeof root.memo === "string" ? root.memo.trim() : undefined),
    how: how || undefined,
    extraMessage,
  };
}

function parseTransactionEnvelope(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null) return {};
  const tx = (body as { transaction?: unknown }).transaction;
  if (typeof tx === "object" && tx !== null) return tx as Record<string, unknown>;
  return body as Record<string, unknown>;
}

export function parseSep6Transaction(body: unknown, railLabel = "SEP-6"): Sep6Transaction {
  const tx = parseTransactionEnvelope(body);
  const id = typeof tx.id === "string" ? tx.id.trim() : "";
  const status = typeof tx.status === "string" ? tx.status.trim() : "";
  if (!id || !status) {
    throw new AnchorDepositError(`${config.anchorHomeDomain}'s ${railLabel} transaction response was missing id or status`);
  }
  const message = typeof tx.message === "string" && tx.message.trim() !== "" ? tx.message.trim() : undefined;
  const moreInfoUrl =
    typeof tx.more_info_url === "string" && tx.more_info_url.trim() !== "" ? tx.more_info_url.trim() : undefined;
  const expiresAt = typeof tx.expires_at === "string" && tx.expires_at.trim() !== "" ? tx.expires_at.trim() : undefined;
  const amountIn = validatedDecimalAmount(tx.amount_in, FIAT_AMOUNT_DECIMALS);
  const amountOut = validatedDecimalAmount(tx.amount_out, USDC_AMOUNT_DECIMALS);
  const amountFee = validatedDecimalAmount(tx.amount_fee, USDC_AMOUNT_DECIMALS);
  return {
    id,
    status,
    message,
    moreInfoUrl,
    expiresAt,
    amountIn,
    amountOut,
    amountFee,
    amountInAsset: optionalAsset(tx.amount_in_asset),
    amountOutAsset: optionalAsset(tx.amount_out_asset),
    amountFeeAsset: optionalAsset(tx.amount_fee_asset),
    bankDetails: parseBankDetails({ ...tx, instructions: tx.instructions }),
  };
}

/** Reads advertised min/max from `/sep6/info` for the anchor's USDC
 * deposit. Missing limits mean the sandbox advertises none -- the service
 * then skips the range check rather than inventing 50–3000 TRY. */
export async function fetchSep6DepositLimits(options: Sep6Options = {}): Promise<Sep6Limits> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { transferServer, assetCode } = await resolveTransferServer(fetchImpl, options.store);
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(`${transferServer}/info`, { method: "GET" });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s SEP-6 info endpoint: ${reason}`);
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorUnavailableError(
      `${config.anchorHomeDomain} refused SEP-6 info (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const body = await tryReadJson(response);
  const deposit =
    typeof body === "object" && body !== null ? (body as { deposit?: Record<string, Record<string, unknown>> }).deposit : undefined;
  const assetInfo = deposit?.[assetCode];
  const minAmount = typeof assetInfo?.min_amount === "string" ? assetInfo.min_amount.trim() : undefined;
  const maxAmount = typeof assetInfo?.max_amount === "string" ? assetInfo.max_amount.trim() : undefined;
  return { minAmount: minAmount || undefined, maxAmount: maxAmount || undefined, assetCode };
}

export async function openSep6Deposit(
  params: OpenSep6DepositParams,
  options: Sep6Options = {},
): Promise<OpenSep6DepositResult> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { transferServer, assetCode } = await resolveTransferServer(fetchImpl);
  const url = new URL(`${transferServer}/deposit`);
  url.searchParams.set("asset_code", assetCode);
  url.searchParams.set("account", params.account);
  // This sandbox (and SEP-6 deposit generally) takes the *off-chain* amount
  // -- TRY at 2 decimal places -- not the USDC 7dp string. Sending
  // "90.0000000" is refused with "amount supports at most 2 decimal places".
  url.searchParams.set("amount", params.amount);
  url.searchParams.set("funding_method", "bank_account");
  if (params.memo.length > 0 && params.memo.length <= 28) {
    url.searchParams.set("memo", params.memo);
    url.searchParams.set("memo_type", "text");
  }

  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${params.token}` },
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s SEP-6 deposit endpoint: ${reason}`);
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorDepositError(
      `${config.anchorHomeDomain} refused the deposit (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const body = await tryReadJson(response);
  const root = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const id = typeof root.id === "string" ? root.id.trim() : "";
  if (!id) {
    throw new AnchorDepositError(`${config.anchorHomeDomain}'s SEP-6 deposit response did not include an id`);
  }
  const moreInfoUrl =
    typeof root.more_info_url === "string" && root.more_info_url.trim() !== ""
      ? root.more_info_url.trim()
      : `${transferServer}/tx/${encodeURIComponent(id)}`;
  // `eta` on this sandbox is "seconds until USDC lands *after* the bank
  // transfer" (5), not how long the client has to pay -- never treat it as
  // an expiry.
  const expiresAt =
    typeof root.expires_at === "string" && root.expires_at.trim() !== "" ? root.expires_at.trim() : undefined;
  const amountIn = validatedDecimalAmount(root.amount_in, FIAT_AMOUNT_DECIMALS) ?? validatedDecimalAmount(params.amount, FIAT_AMOUNT_DECIMALS);
  return { id, bankDetails: parseBankDetails(body), moreInfoUrl, expiresAt, amountIn };
}

export async function fetchSep6Transaction(
  id: string,
  token: string,
  options: Sep6Options = {},
): Promise<Sep6Transaction> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { transferServer } = await resolveTransferServer(fetchImpl);
  const url = new URL(`${transferServer}/transaction`);
  url.searchParams.set("id", id);
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s SEP-6 transaction endpoint: ${reason}`);
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorUnavailableError(
      `${config.anchorHomeDomain} refused SEP-6 transaction (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  return parseSep6Transaction(await tryReadJson(response));
}

export async function simulateSep6BankTransfer(
  id: string,
  amount: string,
  options: Sep6Options = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { transferServer } = await resolveTransferServer(fetchImpl);
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(`${transferServer}/tx/${encodeURIComponent(id)}/simulate-bank-transfer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount }),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${config.anchorHomeDomain}'s simulate endpoint: ${reason}`);
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    // The sandbox returns 409 when the transfer was already applied
    // (double-click, or the operator used the more-info URL). Treat that
    // as success so the following poll can surface "Money received".
    if (response.status === 409) {
      return;
    }
    throw new AnchorDepositError(
      `${config.anchorHomeDomain} refused the simulated transfer (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
      { simulate: true },
    );
  }
}

/** The hackathon sandbox home domain -- simulate is only offered here.
 * Everything else is discovered from stellar.toml; this is the one
 * sandbox-vs-real fork the spec itself names. */
export function isSandboxAnchor(homeDomain: string = config.anchorHomeDomain): boolean {
  return homeDomain === "tr-mock-anchor.fly.dev";
}
