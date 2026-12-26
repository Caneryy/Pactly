/**
 * Issue #249: one-off audit for bookings already affected before the
 * reconcile change. Looks on Horizon for payments to the provider from the
 * booking's client with the booking's exact balance amount, and lists every
 * booking where more than one distinct confirmed payment exists so an admin
 * can review it.
 */
import { Horizon } from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { resolveUsdcAsset, type ResolveUsdcAssetOptions, type UsdcAsset } from "../anchor/usdc.js";
import { listBookingsWithNonZeroBalance } from "../db/bookings.js";
import type { Db } from "../db/client.js";
import { getProviderProfileById } from "../db/providerProfiles.js";
import { PaymentUnavailableError } from "../payments/errors.js";

export interface AccountPaymentRecord {
  id?: string;
  type?: string;
  from?: string;
  to?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  amount?: string;
  transaction_hash?: string;
  transaction_successful?: boolean;
}

export interface DuplicateBalancePaymentDeps {
  /** Overrides how the USDC asset is resolved. */
  resolveUsdcAsset?: (options?: ResolveUsdcAssetOptions) => Promise<UsdcAsset>;
  /** Overrides Horizon's account payments read (tests inject this). */
  listAccountPayments?: (account: string) => Promise<AccountPaymentRecord[]>;
}

export interface DuplicateBalancePayment {
  bookingId: string;
  providerWalletAddress: string;
  clientWalletAddress: string;
  /** Integer string, smallest unit (AD-7). */
  amount: string;
  asset: string;
  txHashes: string[];
}

function horizonUrl(): string {
  return config.stellarNetworkPassphrase.startsWith("Public Global Stellar Network")
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
}

async function defaultListAccountPayments(account: string): Promise<AccountPaymentRecord[]> {
  try {
    const page = await new Horizon.Server(horizonUrl())
      .payments()
      .forAccount(account)
      .limit(200)
      .order("desc")
      .call();
    return ((page as { records?: unknown[] }).records ?? []) as AccountPaymentRecord[];
  } catch (error) {
    throw new PaymentUnavailableError(
      `Could not read provider payments from Horizon: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Exact decimal-to-smallest-unit conversion for Horizon's 7-decimal
 * amounts, without a float round trip. */
function decimalToSmallestUnits(value: string, decimals = 7): bigint | undefined {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const [whole = "0", fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) return undefined;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

export async function findDuplicateBalancePayments(
  db: Db,
  deps: DuplicateBalancePaymentDeps = {},
): Promise<DuplicateBalancePayment[]> {
  const resolveUsdc = deps.resolveUsdcAsset ?? resolveUsdcAsset;
  const listAccountPayments = deps.listAccountPayments ?? defaultListAccountPayments;
  const usdc = await resolveUsdc();
  const bookings = await listBookingsWithNonZeroBalance(db);
  const paymentsByProvider = new Map<string, AccountPaymentRecord[]>();
  const profileByBooking = new Map<string, Awaited<ReturnType<typeof getProviderProfileById>>>();
  for (const booking of bookings) {
    const profile = await getProviderProfileById(db, booking.providerProfileId);
    profileByBooking.set(booking.id, profile);
    if (!profile) continue;
    if (!paymentsByProvider.has(profile.walletAddress)) {
      paymentsByProvider.set(profile.walletAddress, await listAccountPayments(profile.walletAddress));
    }
  }

  const duplicates: DuplicateBalancePayment[] = [];
  for (const booking of bookings) {
    const profile = profileByBooking.get(booking.id);
    if (!profile) continue;
    const payments = paymentsByProvider.get(profile.walletAddress) ?? [];
    const expected = BigInt(booking.balanceAmount);
    const txHashes = new Set<string>();
    for (const payment of payments) {
      if (payment.type !== "payment") continue;
      if (payment.transaction_successful === false) continue;
      if (payment.to !== profile.walletAddress) continue;
      if (payment.from !== booking.clientWalletAddress) continue;
      if (payment.asset_code !== usdc.code || payment.asset_issuer !== usdc.issuer) continue;
      if (typeof payment.amount !== "string") continue;
      const amount = decimalToSmallestUnits(payment.amount);
      if (amount === undefined || amount !== expected) continue;
      const hash = payment.transaction_hash ?? payment.id;
      if (hash) txHashes.add(hash);
    }
    if (txHashes.size > 1) {
      duplicates.push({
        bookingId: booking.id,
        providerWalletAddress: profile.walletAddress,
        clientWalletAddress: booking.clientWalletAddress,
        amount: booking.balanceAmount,
        asset: usdc.code,
        txHashes: [...txHashes].sort(),
      });
    }
  }
  return duplicates;
}
