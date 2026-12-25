/** Issue #249: provider manual "check again" route for a confirming cash-out. */
import "./testConfigEnv.js";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Keypair, rpc } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { buildBalancePaymentTransaction } from "../src/payments/stellar.js";
import { insertCashOutSync } from "../src/db/cashOuts.js";
import { closeDatabase, openTestDatabase, seedProviderProfile, sessionJwt } from "./helpers.js";

const FAKE_USDC = {
  code: "USDC",
  issuer: Keypair.random().publicKey(),
  contractId: "CFAKEUSDC0000000000000000000000000000000000000000",
};

async function authHeader(walletAddress: string): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await sessionJwt(walletAddress)}`, "content-type": "application/json" };
}

test("POST /me/provider/cash-out/:id/reconcile confirms a submitted transfer once", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const treasury = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const built = await buildBalancePaymentTransaction(
      {
        sourceAddress: provider,
        destinationAddress: treasury,
        assetCode: FAKE_USDC.code,
        assetIssuer: FAKE_USDC.issuer,
        amount: "5000000",
      },
      { getAccount: async (publicKey) => new Account(publicKey, "0") },
    );
    const id = randomUUID();
    insertCashOutSync(result.db, {
      id,
      providerWalletAddress: provider,
      anchorTransactionId: `anchor-${id}`,
      treasuryAccount: treasury,
      memo: "1",
      memoType: "id",
      amount: "5000000",
      fiatAmount: "20",
      fiatCurrency: "TRY",
      anchorStatus: "pending",
      status: "awaiting_signature",
      paymentBuiltHash: built.txHash,
      paymentBuiltExpiresAt: now + 300,
      paymentSubmittedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const app = createApp(result.db, {
      reconcilePaymentDeps: {
        resolveUsdcAsset: async () => FAKE_USDC,
        getTransaction: async () =>
          ({
            status: rpc.Api.GetTransactionStatus.SUCCESS,
            envelopeXdr: built.unsignedXdr,
          }) as unknown as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(provider);
    const response = await app.request(`/me/provider/cash-out/${id}/reconcile`, { method: "POST", headers });
    assert.equal(response.status, 200);
    const view = (await response.json()) as { status: string; statusLabel: string };
    assert.equal(view.status, "sent");
    assert.equal(view.statusLabel, "Sent");
  } finally {
    closeDatabase(result);
  }
});
