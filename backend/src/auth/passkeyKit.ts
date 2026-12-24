/**
 * Stellar Passkey Kit (jury ask): Face ID / fingerprint creates a Soroban
 * smart wallet (`C…`) in the browser. SEP-10, SEP-6 and Trustless Work still
 * need a classic `G…` account, so this module also derives a rail keypair
 * from the contract id, stores that seed, and issues the Pactly JWT with
 * the rail as `sub`. The browser still runs `createWallet` / `connectWallet`;
 * this backend (1) fee-sponsors the `C…` deploy and (2) signs classic
 * envelopes with the rail via `/me/sign`.
 *
 * The backend rebuilds only classified address-authorized calls and
 * reserves their simulated maximum cost in the sponsorship ledger.
 */
import { createHash, randomUUID } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import {
  BASE_FEE,
  Keypair,
  StrKey,
  type Transaction,
  Networks,
  Operation,
  TransactionBuilder,
  rpc as StellarRpc,
} from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { outboundFetch } from "../http/outbound.js";
import { encryptSecret, passkeyKitRailKeypair } from "../custodial/keys.js";
import type { Db } from "../db/client.js";
import { getUserByWalletAddress, insertUser, updateUserWalletAndSecret, saveVerifiedWalletCredential, deleteWalletCredential } from "../db/users.js";
import { issuePactlyJwt } from "./challenge.js";
import { findSponsorship, finishSponsorship, reserveSponsorship } from "../db/sponsorship.js";
import { SponsorPolicyError, type SponsoredCall } from "./sponsorPolicy.js";

/** Stored on `users.encrypted_secret` so `/me/sign` knows there is no seed. */
export const PASSKEY_KIT_SECRET_MARKER = "passkey-kit";

const SUBMIT_POLL_MS = 2_000;
const SUBMIT_POLL_ATTEMPTS = 20;

export class PasskeyKitSubmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasskeyKitSubmitError";
  }
}

export class PasskeyKitAccountError extends Error {
  constructor(message = "That is not a Passkey Kit smart wallet.") {
    super(message);
    this.name = "PasskeyKitAccountError";
  }
}

export function isPasskeyKitUserSecret(encryptedSecret: string): boolean {
  return encryptedSecret === PASSKEY_KIT_SECRET_MARKER;
}

/** Deterministic G… that pays fees on testnet. Not the user's wallet. */
export function passkeyKitFeePayer(): Keypair {
  if (config.passkeySponsorSecret) return Keypair.fromSecret(config.passkeySponsorSecret);
  if (config.stellarNetworkPassphrase !== Networks.TESTNET) {
    throw new SponsorPolicyError("SPONSOR_UNAVAILABLE", "The fee sponsor is not configured.", 503);
  }
  const seed = createHash("sha256").update(`pactly-passkey-kit-fee-payer:${config.pactlyAuthSigningSecret}`).digest();
  return Keypair.fromRawEd25519Seed(seed);
}

/**
 * Classic G… that holds USDC and signs SEP-10 / Trustless Work for a
 * Passkey Kit `C…` identity. Smart wallets cannot friendbot, cannot open a
 * classic trustline, and cannot sign a SEP-10 challenge — the TRY deposit
 * and lock still need this rail. Derived from the contract id so reconnect
 * always lands on the same account.
 */
export { passkeyKitRailKeypair } from "../custodial/keys.js";

function rpcServer(): StellarRpc.Server {
  return new StellarRpc.Server(config.sorobanRpcUrl, { allowHttp: true });
}

async function loadFeePayer(payer: Keypair, server: StellarRpc.Server) {
  try {
    return await server.getAccount(payer.publicKey());
  } catch {
    if (config.stellarNetworkPassphrase !== Networks.TESTNET || config.passkeySponsorSecret) {
      throw new SponsorPolicyError("SPONSOR_UNAVAILABLE", "The fee sponsor account is unavailable.", 503);
    }
  }
  const url = new URL(config.friendbotUrl);
  url.searchParams.set("addr", payer.publicKey());
  const response = await outboundFetch(url);
  if (!response.ok) {
    throw new PasskeyKitSubmitError(`Friendbot refused to fund the passkey fee-payer (HTTP ${response.status}).`);
  }
  return server.getAccount(payer.publicKey());
}

export async function submitPasskeyKitXdr(db: Db, call: SponsoredCall): Promise<{ hash: string }> {
  const prior = findSponsorship(db, call.id);
  if (prior?.state === "confirmed") return { hash: prior.hash };
  if (prior?.state === "failed") throw new SponsorPolicyError("SPONSOR_ALREADY_USED", "This wallet request already finished.", 409);

  const server = rpcServer();
  let hash = prior?.hash;
  try {
    if (!hash) {
      const payer = passkeyKitFeePayer();
      const account = await loadFeePayer(payer, server);
      const rebuilt = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: config.stellarNetworkPassphrase,
      }).addOperation(Operation.invokeHostFunction({ func: call.operation.func, auth: call.operation.auth })).setTimeout(60).build();
      const prepared: Transaction = await server.prepareTransaction(rebuilt);
      const fee = Number(prepared.fee);
      if (!Number.isSafeInteger(fee) || fee < Number(BASE_FEE) || fee > config.passkeySponsorMaxFee) {
        throw new SponsorPolicyError("SPONSOR_FEE_LIMIT", "The simulated wallet fee exceeds the sponsorship limit.");
      }

      prepared.sign(payer);
      hash = Buffer.from(prepared.hash()).toString("hex");
      const reserved = reserveSponsorship(db, {
        id: call.id, day: new Date().toISOString().slice(0, 10), hash, reservedFee: fee,
        caller: call.caller, classification: call.classification,
      }, config.passkeySponsorDailyBudget);
      if (!reserved) {
        if (findSponsorship(db, call.id)) {
          throw new SponsorPolicyError("SPONSOR_PENDING", "This wallet request is already processing.", 409);
        }
        throw new SponsorPolicyError("SPONSOR_BUDGET", "Today's fee sponsorship budget has been used. Try again tomorrow.", 503);
      }
      const sent = await server.sendTransaction(prepared);
      if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
        finishSponsorship(db, call.id, "failed", 0);
        throw new PasskeyKitSubmitError("The network rejected the wallet transaction.");
      }
    }

    for (let attempt = 0; attempt < SUBMIT_POLL_ATTEMPTS; attempt += 1) {
      const result = await server.getTransaction(hash);
      if (result.status !== StellarRpc.Api.GetTransactionStatus.NOT_FOUND) {
        const actualFee = Number(result.resultXdr.feeCharged);
        const success = result.status === StellarRpc.Api.GetTransactionStatus.SUCCESS;
        finishSponsorship(db, call.id, success ? "confirmed" : "failed", actualFee);
        if (!success) throw new PasskeyKitSubmitError("The wallet transaction failed on chain.");
        return { hash };
      }
      await new Promise(resolve => setTimeout(resolve, SUBMIT_POLL_MS));
    }
    throw new SponsorPolicyError("SPONSOR_PENDING", "The wallet transaction is still pending. Retry this request to check its status.", 409);
  } catch (error) {
    if (error instanceof SponsorPolicyError || error instanceof PasskeyKitSubmitError) throw error;
    // Leave reservations in place when RPC cannot say whether it accepted the transaction.
    throw new PasskeyKitSubmitError("Could not submit or verify the wallet transaction.");
  }
}

export interface PasskeyKitSession {
  token: string;
  walletAddress: string;
  contractId: string;
}

/**
 * WebAuthn's stored credential key is a COSE_Key, not a raw SEC-1 point --
 * `verifyAuthenticationResponse` decodes the former. Rebuilds an EC2/P-256
 * COSE map (kty 2, alg ES256, crv P-256) from the kit's 65-byte key, or
 * `undefined` when the input is not exactly one uncompressed point.
 */
export function sec1PublicKeyToCose(publicKey: Buffer): Buffer | undefined {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    return undefined;
  }
  const map = new Map<number, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, new Uint8Array(publicKey.subarray(1, 33))],
    [-3, new Uint8Array(publicKey.subarray(33, 65))],
  ]);
  return Buffer.from(isoCBOR.encode(map as never));
}

/** Issues a Pactly JWT for the `G…` rail behind a Passkey Kit `C…` wallet,
 * creating (or migrating) the users row on first sight. The Face ID step
 * still deploys the smart wallet; deposits and lock use the rail key. */
export async function sessionForPasskeyKitWallet(
  db: Db,
  contractId: string,
  credential: { id: string; publicKey: string; counter: number; obsolete: string[]; now: number },
): Promise<PasskeyKitSession> {
  if (!StrKey.isValidContract(contractId)) {
    throw new PasskeyKitAccountError();
  }
  const rail = passkeyKitRailKeypair(contractId);
  const railAddress = rail.publicKey();
  const encryptedSecret = encryptSecret(rail.secret());

  let user = await getUserByWalletAddress(db, railAddress);
  if (!user) {
    const legacy = await getUserByWalletAddress(db, contractId);
    if (legacy && isPasskeyKitUserSecret(legacy.encryptedSecret)) {
      await updateUserWalletAndSecret(db, legacy.id, {
        walletAddress: railAddress,
        encryptedSecret,
        funded: false,
        usdcTrustline: false,
      });
      user = await getUserByWalletAddress(db, railAddress);
    } else {
      const id = randomUUID();
      await insertUser(db, {
        id,
        displayName: "",
        walletAddress: railAddress,
        encryptedSecret,
        createdAt: Date.now(),
      });
      user = await getUserByWalletAddress(db, railAddress);
    }
  } else if (isPasskeyKitUserSecret(user.encryptedSecret)) {
    await updateUserWalletAndSecret(db, user.id, {
      walletAddress: railAddress,
      encryptedSecret,
      funded: false,
      usdcTrustline: false,
    });
    user = await getUserByWalletAddress(db, railAddress);
  }
  if (!user) {
    throw new PasskeyKitAccountError();
  }
  const stored = saveVerifiedWalletCredential(db, {
    id: credential.id, userId: user.id, publicKey: credential.publicKey,
    counter: credential.counter, transports: [], createdAt: credential.now,
  }, contractId);
  if (!stored) throw new PasskeyKitAccountError("The wallet assertion was already used.");
  for (const id of credential.obsolete) deleteWalletCredential(db, user.id, id);
  return { token: await issuePactlyJwt(railAddress), walletAddress: railAddress, contractId };
}

