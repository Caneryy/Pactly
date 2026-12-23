import { and, eq, or } from "drizzle-orm";
import { FeeBumpTransaction, StrKey, WebAuth } from "@stellar/stellar-sdk";
import { config } from "../config.js";
import { discoverAnchorSepEndpoints, type FetchLike } from "../anchor/stellar-toml.js";
import { resolveUsdcAsset } from "../anchor/usdc.js";
import type { Db } from "../db/client.js";
import { bookings, cashOuts, providerProfiles } from "../db/schema.js";
import { parseEnvelope, passkeyKitRailKeypair } from "./keys.js";

export type SigningClassification = "anchor_challenge" | "usdc_trustline" | "balance_payment" | "cash_out" | "escrow";
type Decision = { classification: SigningClassification; hash: string; freshAssertion: boolean };

export class SigningPolicyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const forbidden = () => new SigningPolicyError("SIGNING_OPERATION_NOT_ALLOWED", "Pactly cannot sign this transaction.");
const MAX_TRUSTLINE_FEE = 100_000n;

export async function classifySigningRequest(
  db: Db,
  wallet: string,
  envelopeXdr: string,
  passkeyContractId: string | undefined,
  tomlFetch?: FetchLike,
): Promise<Decision> {
  if (passkeyContractId !== undefined && (!StrKey.isValidContract(passkeyContractId) ||
    passkeyKitRailKeypair(passkeyContractId).publicKey() !== wallet)) {
    throw new SigningPolicyError("SIGNING_WALLET_MISMATCH", "This passkey contract does not belong to the session wallet.");
  }

  const envelope = parseEnvelope(envelopeXdr);
  const feeBump = envelope instanceof FeeBumpTransaction;
  const tx = feeBump ? envelope.innerTransaction : envelope;
  const operations = tx.operations;
  const [firstOperation] = operations;
  if (!operations.length || operations.some(op => op.type === "setOptions" || op.type === "accountMerge")) {
    throw forbidden();
  }

  const hash = Buffer.from(tx.hash()).toString("hex");
  const signedHash = Buffer.from(envelope.hash()).toString("hex");
  const decision = (classification: SigningClassification, freshAssertion = false): Decision => {
    // For an outer signature, the session wallet must be the fee source.
    // Bound the fee charged to that wallet as well as the inner work.
    if (feeBump && (envelope.feeSource !== wallet || BigInt(envelope.fee) > MAX_TRUSTLINE_FEE)) {
      throw new SigningPolicyError("SIGNING_FEE_NOT_ALLOWED", "The fee bump does not match this wallet or exceeds the signing fee limit.");
    }
    return { classification, hash: signedHash, freshAssertion: freshAssertion || feeBump };
  };

  if (!feeBump && tx.sequence === "0" && operations.every(op => op.type === "manageData")) {
    const anchor = await discoverAnchorSepEndpoints(config.anchorHomeDomain, tomlFetch);
    try {
      const challenge = WebAuth.readChallengeTx(
        tx.toXDR(), anchor.signingKey, config.stellarNetworkPassphrase,
        config.anchorHomeDomain, new URL(anchor.webAuthEndpoint).host,
      );
      if (challenge.clientAccountID !== wallet) throw forbidden();
      return decision("anchor_challenge");
    } catch {
      throw new SigningPolicyError("SIGNING_CHALLENGE_INVALID", "The anchor challenge could not be verified for this wallet.");
    }
  }

  if (operations.length === 1 && firstOperation?.type === "changeTrust") {
    const op = firstOperation;
    const asset = await resolveUsdcAsset({ fetchImpl: tomlFetch });
    if (
      !("getIssuer" in op.line) ||
      op.line.getCode() !== asset.code ||
      op.line.getIssuer() !== asset.issuer ||
      (op.source ?? tx.source) !== wallet ||
      tx.source !== wallet ||
      Number(op.limit) <= 0 ||
      BigInt(tx.fee) > MAX_TRUSTLINE_FEE
    ) {
      throw forbidden();
    }
    return decision("usdc_trustline");
  }

  if (operations.length === 1 && firstOperation?.type === "payment") {
    const payment = firstOperation;
    if (tx.source !== wallet || (payment.source ?? tx.source) !== wallet) throw forbidden();
    const booking = await db.select({ id: bookings.id }).from(bookings).where(and(
      eq(bookings.clientWalletAddress, wallet), eq(bookings.balancePaymentBuiltHash, hash),
      eq(bookings.balanceState, "unpaid"),
    )).get();
    if (booking) return decision("balance_payment", true);
    const cashOut = await db.select({ id: cashOuts.id }).from(cashOuts).where(and(
      eq(cashOuts.providerWalletAddress, wallet), eq(cashOuts.paymentBuiltHash, hash),
      eq(cashOuts.status, "awaiting_signature"),
    )).get();
    if (cashOut) return decision("cash_out", true);
    throw forbidden();
  }

  if (operations.length === 1 && firstOperation?.type === "invokeHostFunction") {
    const booking = await db.select({ id: bookings.id }).from(bookings)
      .innerJoin(providerProfiles, eq(bookings.providerProfileId, providerProfiles.id))
      .where(and(
        or(eq(bookings.clientWalletAddress, wallet), eq(providerProfiles.walletAddress, wallet)),
        or(
          eq(bookings.escrowDeployTxHash, hash), eq(bookings.escrowFundTxHash, hash),
          eq(bookings.escrowCompleteTxHash, hash), eq(bookings.escrowApproveTxHash, hash),
          eq(bookings.escrowReleaseTxHash, hash), eq(bookings.escrowDisputeTxHash, hash),
          eq(bookings.escrowResolveTxHash, hash),
        ),
      )).get();
    if (booking) return decision("escrow", true);
  }

  throw forbidden();
}
