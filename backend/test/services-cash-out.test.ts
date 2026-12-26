/**
 * Issue #249: cash-out transfer reconciliation against the ledger.
 * Everything is injected: no anchor or Stellar network is reached.
 */
import "./testConfigEnv.js";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

import { config } from "../src/config.js";
import { getCashOut, reconcileCashOutPayment, startCashOut, submitCashOut } from "../src/services/cashOut.js";
import { PaymentConfirmingError, PaymentUnavailableError } from "../src/payments/errors.js";
import { buildBalancePaymentTransaction } from "../src/payments/stellar.js";
import { getCashOutById, insertCashOutSync } from "../src/db/cashOuts.js";
import { closeDatabase, openTestDatabase, seedProviderProfile } from "./helpers.js";

const FAKE_USDC = {
  code: "USDC",
  issuer: Keypair.random().publicKey(),
  contractId: "CFAKEUSDC0000000000000000000000000000000000000000",
};
const resolveUsdcAsset = async () => FAKE_USDC;
const getAccount = async (publicKey: string) => new Account(publicKey, "0");

async function buildCashOutPayment(source: string, destination: string, amount: string) {
  return buildBalancePaymentTransaction(
    {
      sourceAddress: source,
      destinationAddress: destination,
      assetCode: FAKE_USDC.code,
      assetIssuer: FAKE_USDC.issuer,
      amount,
    },
    { getAccount },
  );
}

function seedCashOut(
  result: ReturnType<typeof openTestDatabase>,
  values: {
    id?: string;
    provider: string;
    treasury: string;
    amount?: string;
    builtHash?: string | null;
    expiresAt?: number | null;
    submittedAt?: number | null;
    status?: "awaiting_signature" | "waiting" | "sent" | "paid_out" | "failed";
    anchorStatus?: string;
    now: number;
  },
): string {
  const id = values.id ?? randomUUID();
  insertCashOutSync(result.db, {
    id,
    providerWalletAddress: values.provider,
    anchorTransactionId: `anchor-${id}`,
    treasuryAccount: values.treasury,
    memo: "1",
    memoType: "id",
    amount: values.amount ?? "5000000",
    fiatAmount: "20",
    fiatCurrency: "TRY",
    anchorStatus: values.anchorStatus ?? "pending",
    status: values.status ?? "awaiting_signature",
    paymentBuiltHash: values.builtHash ?? null,
    paymentBuiltExpiresAt: values.expiresAt ?? null,
    paymentSubmittedAt: values.submittedAt ?? null,
    createdAt: values.now,
    updatedAt: values.now,
  });
  return id;
}

test("a submit timeout leaves a cash-out confirming, and reconciliation marks it sent once", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const treasury = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const built = await buildCashOutPayment(provider, treasury, "5000000");
    const id = seedCashOut(result, {
      provider,
      treasury,
      builtHash: built.txHash,
      expiresAt: now + 300,
      now,
    });

    await assert.rejects(
      () =>
        submitCashOut(result.db, provider, id, built.unsignedXdr, {
          now: () => now * 1000,
          submitPayment: {
            sendTransaction: async () => ({ status: "PENDING", hash: built.txHash }) as rpc.Api.SendTransactionResponse,
            waitForTransaction: async () => {
              throw new PaymentUnavailableError("timed out");
            },
          },
        }),
      PaymentUnavailableError,
    );
    const pendingRow = await getCashOutById(result.db, id);
    assert.ok(pendingRow?.paymentSubmittedAt);
    const pendingView = await getCashOut(result.db, provider, id, { now: () => now * 1000 });
    assert.equal(pendingView.status, "confirming");
    assert.equal(pendingView.statusLabel, "Confirming payment");

    const outcome = await reconcileCashOutPayment(result.db, id, {
      now,
      resolveUsdcAsset,
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.SUCCESS, envelopeXdr: built.unsignedXdr }) as unknown as rpc.Api.GetTransactionResponse,
    });
    assert.equal(outcome, "confirmed");
    const row = await getCashOutById(result.db, id);
    assert.equal(row?.status, "sent");
    assert.equal(row?.paymentTxHash, built.txHash);
    assert.equal(row?.paymentBuiltHash, null);
    assert.equal(row?.paymentSubmittedAt, null);
    assert.ok(row?.sentAt);

    assert.equal(
      await reconcileCashOutPayment(result.db, id, {
        now,
        resolveUsdcAsset,
        getTransaction: async () => {
          throw new Error("must not be looked up twice");
        },
      }),
      "none",
    );
  } finally {
    closeDatabase(result);
  }
});

test("a new cash-out is refused while an earlier envelope could still be included and released after its time bounds", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const treasury = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const built = await buildCashOutPayment(provider, treasury, "5000000");
    const id = seedCashOut(result, {
      provider,
      treasury,
      builtHash: built.txHash,
      expiresAt: now + 300,
      submittedAt: now,
      now,
    });

    await assert.rejects(
      () => startCashOut(result.db, provider, "5000000", { now: () => (now + 100) * 1000 }),
      PaymentConfirmingError,
    );

    // After the bounds pass, the earlier envelope is released before the new
    // build proceeds (the missing anchor session then refuses further work,
    // but the old hash has already been released).
    await assert.rejects(
      () => startCashOut(result.db, provider, "5000000", { now: () => (now + 301) * 1000 }),
      (error: unknown) => !(error instanceof PaymentConfirmingError),
    );
    const row = await getCashOutById(result.db, id);
    assert.equal(row?.paymentBuiltHash, null);
    assert.equal(row?.status, "failed");
  } finally {
    closeDatabase(result);
  }
});

test("cash-out reconciliation refuses confirmed operations that do not match what was built", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    const treasury = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const built = await buildCashOutPayment(provider, treasury, "5000000");
    const id = seedCashOut(result, {
      provider,
      treasury,
      builtHash: built.txHash,
      expiresAt: now + 300,
      now,
    });
    const wrong = new TransactionBuilder(new Account(provider, "0"), {
      fee: "100",
      networkPassphrase: config.stellarNetworkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination: Keypair.random().publicKey(),
          asset: new Asset(FAKE_USDC.code, FAKE_USDC.issuer),
          amount: "0.5000000",
        }),
      )
      .setTimeout(300)
      .build();
    const outcome = await reconcileCashOutPayment(result.db, id, {
      now,
      resolveUsdcAsset,
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.SUCCESS, envelopeXdr: wrong.toXDR() }) as unknown as rpc.Api.GetTransactionResponse,
    });
    assert.equal(outcome, "mismatch");
    const row = await getCashOutById(result.db, id);
    assert.equal(row?.status, "awaiting_signature");
    assert.equal(row?.paymentTxHash, null);
    assert.equal(row?.paymentBuiltHash, built.txHash);
  } finally {
    closeDatabase(result);
  }
});

test("a cash-out whose anchor transaction expired before the transfer confirmed is still marked sent when the transfer lands", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    const treasury = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
    const built = await buildCashOutPayment(provider, treasury, "5000000");
    const id = seedCashOut(result, {
      provider,
      treasury,
      builtHash: built.txHash,
      expiresAt: now + 300,
      submittedAt: now - 10,
      status: "failed",
      anchorStatus: "expired",
      now,
    });
    // Confirm via a fresh row whose status was set before submission (the
    // helper above stores failed directly, mirroring the anchor poller).
    const outcome = await reconcileCashOutPayment(result.db, id, {
      now,
      resolveUsdcAsset,
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.SUCCESS, envelopeXdr: built.unsignedXdr }) as unknown as rpc.Api.GetTransactionResponse,
    });
    assert.equal(outcome, "confirmed");
    const row = await getCashOutById(result.db, id);
    assert.equal(row?.status, "sent");
    assert.equal(row?.paymentTxHash, built.txHash);
    assert.equal(row?.reason, null);
  } finally {
    closeDatabase(result);
  }
});

test("a transfer the network never saw is released after its time bounds pass", async () => {
  const result = openTestDatabase();
  try {
    const provider = Keypair.random().publicKey();
    const treasury = Keypair.random().publicKey();
    const now = Math.floor(Date.now() / 1000);
    const built = await buildCashOutPayment(provider, treasury, "5000000");
    const id = seedCashOut(result, {
      provider,
      treasury,
      builtHash: built.txHash,
      expiresAt: now + 300,
      submittedAt: now,
      now,
    });

    const stillPending = await reconcileCashOutPayment(result.db, id, {
      now: now + 100,
      resolveUsdcAsset,
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.NOT_FOUND }) as unknown as rpc.Api.GetTransactionResponse,
    });
    assert.equal(stillPending, "pending");
    assert.ok((await getCashOutById(result.db, id))?.paymentBuiltHash);

    const released = await reconcileCashOutPayment(result.db, id, {
      now: now + 301,
      resolveUsdcAsset,
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.NOT_FOUND }) as unknown as rpc.Api.GetTransactionResponse,
    });
    assert.equal(released, "released");
    const row = await getCashOutById(result.db, id);
    assert.equal(row?.paymentBuiltHash, null);
    assert.equal(row?.status, "failed");
  } finally {
    closeDatabase(result);
  }
});
