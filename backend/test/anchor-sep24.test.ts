/**
 * Issue #254: the SEP-24 interactive deposit client and its discovery.
 * Every network call is injected; nothing here reaches a live anchor.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";

import {
  fetchSep24DepositInfo,
  fetchSep24Transaction,
  openSep24Deposit,
} from "../src/anchor/sep24.js";
import { resetUsdcAssetCacheForTests } from "../src/anchor/usdc.js";
import { AnchorDepositError, AnchorUnavailableError } from "../src/anchor/errors.js";
import type { AnchorFetchLike } from "../src/anchor/http.js";

const HOME = "tr-mock-anchor.fly.dev";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function toml(signingKey: string, interactive = true): string {
  return `
WEB_AUTH_ENDPOINT="https://${HOME}/auth"
SIGNING_KEY="${signingKey}"
${interactive ? `TRANSFER_SERVER_SEP0024="https://${HOME}/sep24"` : ""}
KYC_SERVER="https://${HOME}/sep12"
ANCHOR_QUOTE_SERVER="https://${HOME}/sep38"

[[CURRENCIES]]
code="USDC"
issuer="${USDC_ISSUER}"

[[CURRENCIES]]
code="TRY"
display_decimals=2
`;
}

function json(status: number, body: unknown) {
  return {
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("fetchSep24DepositInfo reads the interactive server from stellar.toml and its info document", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey());
  let infoUrl = "";
  const fetchImpl: AnchorFetchLike = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep24/info") {
      infoUrl = url;
      return json(200, {
        deposit: { USDC: { enabled: true, min_amount: "50.00", max_amount: "3000.00" } },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const info = await fetchSep24DepositInfo({ fetchImpl });
  assert.equal(infoUrl, `https://${HOME}/sep24/info`);
  assert.equal(info.interactiveTransferServer, `https://${HOME}/sep24`);
  assert.equal(info.assetCode, "USDC");
  assert.equal(info.enabled, true);
  assert.equal(info.minAmount, "50.00");
  assert.equal(info.maxAmount, "3000.00");
});

test("fetchSep24DepositInfo reports a disabled asset as not enabled", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey());
  const fetchImpl: AnchorFetchLike = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep24/info") {
      return json(200, { deposit: { USDC: { enabled: false } } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const info = await fetchSep24DepositInfo({ fetchImpl });
  assert.equal(info.enabled, false);
});

test("fetchSep24DepositInfo fails with a typed error when the toml has no interactive server", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey(), false);
  await assert.rejects(
    () =>
      fetchSep24DepositInfo({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => body }),
      }),
    (error: unknown) =>
      error instanceof AnchorUnavailableError && error.message.includes("TRANSFER_SERVER_SEP0024"),
  );
});

test("openSep24Deposit posts the anchor token and returns the interactive url and transaction id", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey());
  let seen: { url: string; method?: string; auth?: string; sent?: Record<string, unknown> } | undefined;
  const fetchImpl: AnchorFetchLike = async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep24/transactions/deposit/interactive") {
      seen = {
        url,
        method: init?.method,
        auth: init?.headers?.authorization,
        sent: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
      };
      return json(200, {
        type: "interactive_customer_info_needed",
        url: `https://${HOME}/sep24/page/dep-24`,
        id: "dep-24",
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const opened = await openSep24Deposit(
    { token: "anchor-jwt", account: "GACCOUNT", amount: "97.51", memo: "booking-1" },
    { fetchImpl },
  );
  assert.equal(opened.id, "dep-24");
  assert.equal(opened.url, `https://${HOME}/sep24/page/dep-24`);
  assert.equal(seen?.url, `https://${HOME}/sep24/transactions/deposit/interactive`);
  assert.equal(seen?.method, "POST");
  assert.equal(seen?.auth, "Bearer anchor-jwt");
  assert.equal(seen?.sent?.asset_code, "USDC");
  assert.equal(seen?.sent?.account, "GACCOUNT");
  assert.equal(seen?.sent?.amount, "97.51");
  assert.equal(seen?.sent?.memo, "booking-1");
});

test("openSep24Deposit rejects a response missing the url or id", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey());
  const fetchImpl: AnchorFetchLike = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep24/transactions/deposit/interactive") {
      return json(200, { id: "dep-24" });
    }
    throw new Error(`unexpected ${url}`);
  };
  await assert.rejects(
    () => openSep24Deposit({ token: "t", account: "G", amount: "10.00", memo: "m" }, { fetchImpl }),
    AnchorDepositError,
  );
});

test("fetchSep24Transaction parses status and amounts with the shared transaction shape", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey());
  let seenAuth = "";
  let seenId = "";
  const fetchImpl: AnchorFetchLike = async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep24/transaction") {
      seenAuth = init?.headers?.authorization ?? "";
      seenId = parsed.searchParams.get("id") ?? "";
      return json(200, {
        transaction: {
          id: "dep-24",
          status: "completed",
          amount_in: "97.51",
          amount_in_asset: "iso4217:TRY",
          amount_out: "2.0000000",
          amount_out_asset: `stellar:USDC:${USDC_ISSUER}`,
          amount_fee: "0.0500000",
          amount_fee_asset: `stellar:USDC:${USDC_ISSUER}`,
          more_info_url: `https://${HOME}/sep24/tx/dep-24`,
        },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const tx = await fetchSep24Transaction("dep-24", "anchor-jwt", { fetchImpl });
  assert.equal(seenAuth, "Bearer anchor-jwt");
  assert.equal(seenId, "dep-24");
  assert.equal(tx.id, "dep-24");
  assert.equal(tx.status, "completed");
  assert.equal(tx.amountIn, "97.51");
  assert.equal(tx.amountOut, "2.0000000");
  assert.equal(tx.amountFee, "0.0500000");
  assert.equal(tx.moreInfoUrl, `https://${HOME}/sep24/tx/dep-24`);
});

test("fetchSep24Transaction rejects a body missing id or status", async () => {
  resetUsdcAssetCacheForTests();
  const body = toml(Keypair.random().publicKey());
  const fetchImpl: AnchorFetchLike = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => body };
    }
    if (parsed.pathname === "/sep24/transaction") return json(200, { transaction: { id: "dep-24" } });
    throw new Error(`unexpected ${url}`);
  };
  await assert.rejects(() => fetchSep24Transaction("dep-24", "t", { fetchImpl }), AnchorDepositError);
});
