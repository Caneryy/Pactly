import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { apiPostNeedsIdentity, ApiError } from "../src/api/client.js";
import { submitCashOutIdentity } from "../src/api/hooks/cashout.js";
import { submitLocalDepositIdentity } from "../src/api/hooks/actions.js";
import { LocalCurrencyPanel } from "../src/components/LocalCurrencyPanel.js";
import type { LocalDepositView } from "../src/api/types.js";

const fields = [
  { id: "full_name", type: "text" as const, description: "Full name", required: true },
  { id: "id_scan", type: "binary" as const, description: "ID scan", required: true },
];

const session = {
  token: "test-token",
  walletAddress: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
} as Parameters<typeof submitLocalDepositIdentity>[2];

test("409 needsIdentity is returned as data, not thrown as an error", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ needsIdentity: true, fields, existing: { full_name: "Jane Doe" } }, { status: 409 });
  try {
    const result = await apiPostNeedsIdentity<{
      needsIdentity: true;
      fields: unknown[];
      existing: Record<string, unknown>;
    }>("/bookings/booking-1/deposit/local", {}, "test-token");
    assert.equal(result.needsIdentity, true);
    assert.equal(result.fields.length, 2);
    assert.equal(result.existing.full_name, "Jane Doe");
  } finally {
    globalThis.fetch = original;
  }
});

test("other 409 responses still throw ApiError", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ code: "ANCHOR_KYC_FAILED", message: "Rejected." }, { status: 409 });
  try {
    await assert.rejects(
      () => apiPostNeedsIdentity("/bookings/booking-1/deposit/local", {}, "test-token"),
      (error: unknown) => error instanceof ApiError && error.code === "ANCHOR_KYC_FAILED" && error.status === 409,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("deposit and cash-out identity hooks surface the 409 needsIdentity form state", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ needsIdentity: true, fields, existing: {} }, { status: 409 });
  try {
    const deposit = await submitLocalDepositIdentity("booking-1", { full_name: "Jane Doe" }, session);
    assert.ok("needsIdentity" in deposit && deposit.needsIdentity);
    assert.equal(deposit.fields[0]?.id, "full_name");
    assert.equal(deposit.fields[1]?.id, "id_scan");

    const cashOut = await submitCashOutIdentity("5000000", { full_name: "Jane Doe" }, session);
    assert.ok("needsIdentity" in cashOut && cashOut.needsIdentity);
    assert.equal(cashOut.fields[0]?.id, "full_name");
  } finally {
    globalThis.fetch = original;
  }
});

test("LocalCurrencyPanel renders the form from the backend's fields/existing names", () => {
  const deposit: LocalDepositView = {
    status: "waiting",
    statusLabel: "Waiting for your transfer",
    rail: "sep6",
    bankDetails: {},
    holdExpiresAt: null,
    sandbox: false,
    needsIdentity: true,
    fields,
    existing: { full_name: "Jane Doe" },
  };
  const queryClient = new QueryClient();
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(LocalCurrencyPanel, {
        deposit,
        amount: "10000000",
        busy: false,
        onSimulate: () => {},
        onRetry: () => {},
        onSubmitIdentity: async () => {},
      }),
    ),
  );
  assert.ok(html.includes("Full name (required)"));
  assert.ok(html.includes("Jane Doe"));
  assert.ok(html.includes("ID scan (required)"));
  assert.ok(html.includes("Upload this document directly with the anchor"));
});
