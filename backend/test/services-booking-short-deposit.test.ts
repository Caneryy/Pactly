/**
 * Issue #251: lockDeposit compares the wallet's USDC balance with the
 * required deposit. Fixtures use realistic fiat `amount_in` decimals, never
 * a smallest-unit integer in the fiat column.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";

import { lockDeposit, ShortDepositError } from "../src/services/booking.js";
import { setAnchorDeposit } from "../src/db/bookings.js";
import { PaymentUnavailableError } from "../src/payments/errors.js";
import type { EscrowAdapter, UnsignedTransaction } from "../src/escrow/interface.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile, USDC_READY_WALLET_DEPS } from "./helpers.js";

function lockDeps(balance: string) {
  return {
    usdcTrustline: USDC_READY_WALLET_DEPS,
    readUsdcBalance: async () => balance,
  };
}

function fakeContractId(): string {
  return "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
}

function fakeTxHash(): string {
  return "a".repeat(64);
}

function fakeEscrowAdapter(): EscrowAdapter {
  return {
    deploy: async (): Promise<UnsignedTransaction & { contractId: string }> => ({
      contractId: fakeContractId(),
      unsignedXdr: "fake-unsigned-xdr",
      txHash: fakeTxHash(),
    }),
    fund: async () => {
      throw new Error("fund should not be called in these tests");
    },
    complete: async () => {
      throw new Error("complete should not be called");
    },
    approve: async () => {
      throw new Error("approve should not be called");
    },
    release: async () => {
      throw new Error("release should not be called");
    },
    startDispute: async () => {
      throw new Error("startDispute should not be called");
    },
    resolveDispute: async () => {
      throw new Error("resolveDispute should not be called");
    },
    submit: async () => {
      throw new Error("submit should not be called");
    },
  };
}

test("a decimal fiat amount_in no longer throws when the wallet covers the deposit", async () => {
  const result = openTestDatabase();
  try {
    const depositAmount = "5000000";
    const providerProfileId = await seedProviderProfile(result, { walletAddress: Keypair.random().publicKey() });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: Keypair.random().publicKey(),
      depositAmount,
      anchorDeposit: "none",
    });
    await setAnchorDeposit(result.db, bookingId, {
      id: "anchor-fiat",
      status: "completed",
      amountIn: "1500.00",
      amountInAsset: "iso4217:TRY",
      amountOut: "5.0000000",
      amountOutAsset: "stellar:USDC:GISSUER",
      updatedAt: Math.floor(Date.now() / 1000),
    });

    const lockResult = await lockDeposit(result.db, bookingId, fakeEscrowAdapter(), lockDeps(depositAmount));
    assert.equal(lockResult.contractId, fakeContractId());
  } finally {
    closeDatabase(result);
  }
});

test("a fee-reduced amount_out is a shortfall the client can top up", async () => {
  const result = openTestDatabase();
  try {
    const depositAmount = "50000000"; // 5 USDC in 7-decimal smallest units
    const providerProfileId = await seedProviderProfile(result, { walletAddress: Keypair.random().publicKey() });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: Keypair.random().publicKey(),
      depositAmount,
      anchorDeposit: "none",
    });
    await setAnchorDeposit(result.db, bookingId, {
      id: "anchor-fee",
      status: "completed",
      amountIn: "1500.00",
      amountInAsset: "iso4217:TRY",
      amountOut: "4.8500000",
      amountFee: "0.1500000",
      amountOutAsset: "stellar:USDC:GISSUER",
      updatedAt: Math.floor(Date.now() / 1000),
    });

    await assert.rejects(
      async () => lockDeposit(result.db, bookingId, fakeEscrowAdapter(), lockDeps("48500000")),
      (error: unknown) => {
        assert.ok(error instanceof ShortDepositError);
        assert.equal(error.receivedAmount, "48500000");
        assert.equal(error.requiredAmount, depositAmount);
        assert.equal(error.asset, "USDC");
        assert.equal(error.creditedAmount, "48500000");
        assert.equal(error.fiatAmount, "1500.00");
        assert.match(error.message, /top up/);
        return true;
      },
    );
  } finally {
    closeDatabase(result);
  }
});

test("a pre-funded client with no anchor transfer locks", async () => {
  const result = openTestDatabase();
  try {
    const depositAmount = "5000000";
    const providerProfileId = await seedProviderProfile(result, { walletAddress: Keypair.random().publicKey() });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: Keypair.random().publicKey(),
      depositAmount,
      anchorDeposit: "none",
    });

    const lockResult = await lockDeposit(result.db, bookingId, fakeEscrowAdapter(), lockDeps(depositAmount));
    assert.equal(lockResult.contractId, fakeContractId());
  } finally {
    closeDatabase(result);
  }
});

test("a failed balance read is retryable", async () => {
  const result = openTestDatabase();
  try {
    const providerProfileId = await seedProviderProfile(result, { walletAddress: Keypair.random().publicKey() });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: Keypair.random().publicKey(),
      depositAmount: "5000000",
      anchorDeposit: "none",
    });

    await assert.rejects(
      async () =>
        lockDeposit(result.db, bookingId, fakeEscrowAdapter(), {
          usdcTrustline: USDC_READY_WALLET_DEPS,
          readUsdcBalance: async () => {
            throw new Error("horizon down");
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof PaymentUnavailableError);
        return true;
      },
    );
  } finally {
    closeDatabase(result);
  }
});

test("funds reserved for another hold do not count toward this lock", async () => {
  const result = openTestDatabase();
  try {
    const clientWalletAddress = Keypair.random().publicKey();
    const depositAmount = "5000000";
    const providerProfileId = await seedProviderProfile(result, { walletAddress: Keypair.random().publicKey() });
    await seedBooking(result, {
      providerProfileId,
      clientWalletAddress,
      depositAmount,
      anchorDeposit: "none",
    });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress,
      depositAmount,
      anchorDeposit: "none",
    });

    await assert.rejects(
      async () => lockDeposit(result.db, bookingId, fakeEscrowAdapter(), lockDeps(depositAmount)),
      (error: unknown) => {
        assert.ok(error instanceof ShortDepositError);
        assert.equal(error.receivedAmount, "0");
        assert.equal(error.requiredAmount, depositAmount);
        return true;
      },
    );
  } finally {
    closeDatabase(result);
  }
});

test("an existing fiat string in amount_in does not throw", async () => {
  const result = openTestDatabase();
  try {
    const depositAmount = "5000000";
    const providerProfileId = await seedProviderProfile(result, { walletAddress: Keypair.random().publicKey() });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: Keypair.random().publicKey(),
      depositAmount,
      anchorDeposit: "1500,00",
    });

    await assert.rejects(
      async () => lockDeposit(result.db, bookingId, fakeEscrowAdapter(), lockDeps("1000000")),
      (error: unknown) => {
        assert.ok(error instanceof ShortDepositError);
        assert.equal(error.fiatAmount, undefined);
        return true;
      },
    );
  } finally {
    closeDatabase(result);
  }
});
