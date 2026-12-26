import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { BalanceSwapPanel } from "../src/components/BookingActions.js";
import type { BalanceSwapConvertibleAssetsResponse, BalanceSwapQuote } from "../src/api/types.js";

const noop = () => undefined;
const baseProps = {
  loading: false,
  isBusy: false,
  balanceLabel: "1,400.00 TRY",
  onPick: noop,
  onConfirm: noop,
  onChooseAnother: noop,
  onClose: noop,
};

const ASSETS: BalanceSwapConvertibleAssetsResponse["assets"] = [
  {
    asset: { code: "XLM", issuer: null, native: true },
    availableBalance: "9495000000",
    requiredAmount: "20000000",
    maxSendAmount: "20100000",
    path: [],
    expiresAt: 1_800_000_300,
  },
  {
    asset: { code: "EUR", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", native: false },
    availableBalance: "4500000000",
    requiredAmount: "200000000",
    maxSendAmount: "201000000",
    path: [],
    expiresAt: 1_800_000_300,
  },
];

const PREVIEW: { quote: BalanceSwapQuote; unsignedXdr: string } = {
  quote: {
    sourceAsset: { code: "EUR", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", native: false },
    destinationAsset: { code: "USDC", issuer: "GUSDCISSUER" },
    destinationAmount: "10000000",
    sourceAmount: "200000000",
    maxSendAmount: "201000000",
    path: [{ code: "XLM", issuer: null, native: true }],
    expiresAt: 1_800_000_300,
  },
  unsignedXdr: "AAAA",
};

test("the balance swap panel shows the spendable assets and protects the reserve", () => {
  const html = renderToStaticMarkup(createElement(BalanceSwapPanel, { ...baseProps, assets: ASSETS }));

  assert.ok(html.includes("Your minimum XLM reserve and open offers stay untouched."));
  assert.ok(html.includes("Pay with XLM (up to 2.01 XLM)"), "native XLM entry shows the maximum send amount");
  assert.ok(html.includes("Pay with EUR (up to 20.1 EUR)"), "issued asset entry shows the maximum send amount");
  assert.ok(html.includes("Never mind"));
});

test("the balance swap panel explains when no spendable asset can cover the balance", () => {
  const html = renderToStaticMarkup(createElement(BalanceSwapPanel, { ...baseProps, assets: [] }));

  assert.ok(html.includes("No spendable asset on your account can cover this balance right now."));
});

test("the balance swap panel shows the quoted path, max send and expiry before signing", () => {
  const html = renderToStaticMarkup(createElement(BalanceSwapPanel, { ...baseProps, assets: ASSETS, preview: PREVIEW }));

  assert.ok(html.includes("Review this swap before signing"));
  assert.ok(html.includes("You send at most 20.1 EUR and receive the full balance of 1,400.00 TRY in USDC."));
  assert.ok(html.includes("Route: EUR → XLM → USDC"));
  assert.ok(html.includes("Quote expires at"));
  assert.ok(html.includes("Sign and pay with swap"));
  assert.ok(html.includes("Choose another asset"));
});

test("the balance swap panel shows the loading state while assets are fetched", () => {
  const html = renderToStaticMarkup(createElement(BalanceSwapPanel, { ...baseProps, loading: true }));

  assert.ok(html.includes("Loading your assets…"));
});
