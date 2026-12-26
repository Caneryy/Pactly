/**
 * Issue #254: the anchor's SEP-24 interactive deposit client. SEP-24 lets the
 * anchor host its own form (identity, bank details) in a popup window; this
 * module opens that interactive session and polls its transaction status.
 * The status shape is the same as SEP-6's, so parsing is shared with
 * `sep6-deposit.ts` and plain-word mapping stays in the service layer.
 */
import { config } from "../config.js";
import { AnchorDepositError, AnchorUnavailableError } from "./errors.js";
import {
  anchorReasonFromResponse,
  defaultAnchorFetch,
  tryReadJson,
  type AnchorFetchLike,
} from "./http.js";
import { parseSep6Transaction, validatedDecimalAmount, FIAT_AMOUNT_DECIMALS, USDC_AMOUNT_DECIMALS, type Sep6Transaction } from "./sep6-deposit.js";
import { discoverAnchorSepEndpoints } from "./stellar-toml.js";
import { resolveUsdcAsset } from "./usdc.js";

export type Sep24Fetch = AnchorFetchLike;

export interface Sep24Options {
  fetchImpl?: AnchorFetchLike;
}

export interface Sep24DepositInfo {
  interactiveTransferServer: string;
  assetCode: string;
  /** `false` when the anchor's `/info` does not advertise deposit for this asset. */
  enabled: boolean;
  minAmount?: string;
  maxAmount?: string;
}

export interface OpenSep24DepositParams {
  token: string;
  account: string;
  /** Decimal string in local currency (TRY, 2 decimal places). */
  amount: string;
  /** Booking id, sent as the anchor's memo when it accepts one. */
  memo: string;
}

export interface OpenSep24DepositResult {
  id: string;
  url: string;
  expiresAt?: string;
}

async function resolveInteractiveServer(
  fetchImpl: AnchorFetchLike,
): Promise<{ interactiveTransferServer: string; assetCode: string }> {
  let endpoints;
  let usdc;
  try {
    [endpoints, usdc] = await Promise.all([
      discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl),
      resolveUsdcAsset({ fetchImpl }),
    ]);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(
      `Could not resolve ${config.anchorHomeDomain}'s SEP-24 support: ${reason}`,
    );
  }
  if (!endpoints.interactiveTransferServer) {
    throw new AnchorUnavailableError(
      `${config.anchorHomeDomain}'s stellar.toml does not declare TRANSFER_SERVER_SEP0024`,
    );
  }
  return {
    interactiveTransferServer: endpoints.interactiveTransferServer.replace(/\/$/, ""),
    assetCode: usdc.code,
  };
}

/**
 * Reads the interactive transfer server from `stellar.toml` and its `/info`
 * document, returning the deposit asset's advertised limits and whether
 * interactive deposit is enabled for it. A server that cannot be reached or
 * refuses `/info` is a typed unavailable error, never a raw fetch failure.
 */
export async function fetchSep24DepositInfo(options: Sep24Options = {}): Promise<Sep24DepositInfo> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { interactiveTransferServer, assetCode } = await resolveInteractiveServer(fetchImpl);
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(`${interactiveTransferServer}/info`, { method: "GET" });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(
      `Could not reach ${config.anchorHomeDomain}'s SEP-24 info endpoint: ${reason}`,
    );
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorUnavailableError(
      `${config.anchorHomeDomain} refused SEP-24 info (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const body = await tryReadJson(response);
  const deposit =
    typeof body === "object" && body !== null
      ? (body as { deposit?: Record<string, Record<string, unknown>> }).deposit
      : undefined;
  const assetInfo = deposit?.[assetCode];
  const minAmount = typeof assetInfo?.min_amount === "string" ? assetInfo.min_amount.trim() : undefined;
  const maxAmount = typeof assetInfo?.max_amount === "string" ? assetInfo.max_amount.trim() : undefined;
  const enabled = assetInfo !== undefined && assetInfo.enabled !== false;
  return {
    interactiveTransferServer,
    assetCode,
    enabled,
    minAmount: minAmount || undefined,
    maxAmount: maxAmount || undefined,
  };
}

/** Starts a SEP-24 interactive deposit and returns the anchor-hosted page URL
 * and the transaction id. The token is the wallet's cached anchor JWT; it is
 * sent to the anchor only, never returned to the browser. */
export async function openSep24Deposit(
  params: OpenSep24DepositParams,
  options: Sep24Options = {},
): Promise<OpenSep24DepositResult> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { interactiveTransferServer, assetCode } = await resolveInteractiveServer(fetchImpl);
  const body: Record<string, string> = {
    asset_code: assetCode,
    account: params.account,
    amount: params.amount,
  };
  if (params.memo.length > 0 && params.memo.length <= 28) {
    body.memo = params.memo;
    body.memo_type = "text";
  }
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(`${interactiveTransferServer}/transactions/deposit/interactive`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(
      `Could not reach ${config.anchorHomeDomain}'s SEP-24 deposit endpoint: ${reason}`,
    );
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorDepositError(
      `${config.anchorHomeDomain} refused the interactive deposit (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const payload = await tryReadJson(response);
  const root = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const id = typeof root.id === "string" ? root.id.trim() : "";
  const url = typeof root.url === "string" ? root.url.trim() : "";
  if (!id || !url) {
    throw new AnchorDepositError(
      `${config.anchorHomeDomain}'s SEP-24 deposit response was missing id or url`,
    );
  }
  const expiresAt =
    typeof root.expires_at === "string" && root.expires_at.trim() !== "" ? root.expires_at.trim() : undefined;
  return { id, url, expiresAt };
}

/** Polls one SEP-24 transaction by id, returning the same shape as SEP-6 so
 * status mapping and hold extension stay identical for both rails. */
export async function fetchSep24Transaction(
  id: string,
  token: string,
  options: Sep24Options = {},
): Promise<Sep6Transaction> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const { interactiveTransferServer } = await resolveInteractiveServer(fetchImpl);
  const url = new URL(`${interactiveTransferServer}/transaction`);
  url.searchParams.set("id", id);
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(
      `Could not reach ${config.anchorHomeDomain}'s SEP-24 transaction endpoint: ${reason}`,
    );
  }
  if (!response.ok) {
    const reason = await anchorReasonFromResponse(response);
    throw new AnchorUnavailableError(
      `${config.anchorHomeDomain} refused SEP-24 transaction (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  return parseSep6Transaction(await tryReadJson(response), "SEP-24");
}

export { validatedDecimalAmount, FIAT_AMOUNT_DECIMALS, USDC_AMOUNT_DECIMALS };
