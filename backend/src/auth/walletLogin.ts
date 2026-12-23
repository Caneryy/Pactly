import { createHash, randomUUID } from "node:crypto";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { StrKey } from "@stellar/stellar-sdk";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { consumeWebauthnChallenge, deleteWalletCredential, getPasskeyCredentialById, getUserByWalletAddress,
  insertWebauthnChallenge, listPasskeyCredentialsByUserId } from "../db/users.js";
import { clearWalletLoginFailure, recordWalletLoginFailure, walletLoginWait } from "../db/walletLoginFailures.js";
import { PasskeyKitAccountError, passkeyKitRailKeypair, sec1PublicKeyToCose, sessionForPasskeyKitWallet } from "./passkeyKit.js";
import { readWalletSigner, type ReadWalletSigner } from "./walletSigner.js";

export interface WalletLoginDeps {
  readSigner?: ReadWalletSigner;
  now?: () => number;
}

export class WalletLoginError extends Error {
  constructor(message: string, public status: 401 | 429 | 503, public retryAfter?: number) {
    super(message);
    this.name = "WalletLoginError";
  }
}

function credentialIdIsValid(id: string) {
  return id.length >= 1 && id.length <= 1366 && /^[A-Za-z0-9_-]+$/.test(id) &&
    Buffer.from(id, "base64url").toString("base64url") === id;
}

function walletLoginBuckets(contractId: string, ip: string) {
  return [`contract:${contractId}`, `ip:${createHash("sha256").update(ip).digest("hex")}`];
}

function checkWalletLoginLimit(db: Db, buckets: string[], now: number) {
  const wait = walletLoginWait(db, buckets, now);
  if (wait > 0) throw new WalletLoginError("Too many failed attempts. Wait before trying again.", 429, Math.ceil(wait / 1000));
}

export async function beginWalletLogin(db: Db, contractId: string, credentialId: string, ip: string, deps: WalletLoginDeps) {
  if (!StrKey.isValidContract(contractId) || !credentialIdIsValid(credentialId)) throw new PasskeyKitAccountError();
  const now = (deps.now ?? Date.now)();
  checkWalletLoginLimit(db, walletLoginBuckets(contractId, ip), now);
  const options = await generateAuthenticationOptions({
    rpID: config.passkeyRpId, allowCredentials: [{ id: credentialId }], userVerification: "required",
  });
  const loginId = randomUUID();
  await insertWebauthnChallenge(db, {
    id: loginId, kind: "wallet_login", challenge: options.challenge,
    walletContract: contractId, credentialId, expiresAt: now + 5 * 60_000,
  });
  return { loginId, options };
}

async function ledgerCose(read: ReadWalletSigner, contract: string, id: string) {
  try {
    const key = await read(contract, id);
    return key ? sec1PublicKeyToCose(Buffer.from(key)) : undefined;
  } catch {
    throw new WalletLoginError("The wallet network could not be reached. Try again.", 503);
  }
}

export async function finishWalletLogin(
  db: Db, contractId: string, loginId: string, response: AuthenticationResponseJSON, ip: string, deps: WalletLoginDeps,
) {
  if (!StrKey.isValidContract(contractId)) throw new PasskeyKitAccountError();
  const now = (deps.now ?? Date.now)();
  const buckets = walletLoginBuckets(contractId, ip);
  checkWalletLoginLimit(db, buckets, now);
  const deny = (): never => {
    recordWalletLoginFailure(db, buckets, now);
    throw new WalletLoginError("The wallet passkey could not be verified.", 401);
  };
  const pending = await consumeWebauthnChallenge(db, loginId, "wallet_login");
  if (!pending || pending.walletContract !== contractId || pending.expiresAt <= now ||
      !pending.credentialId || response?.id !== pending.credentialId) return deny();

  const read = deps.readSigner ?? readWalletSigner;
  const rail = passkeyKitRailKeypair(contractId).publicKey();
  const existing = (await getUserByWalletAddress(db, rail)) ?? await getUserByWalletAddress(db, contractId);
  const prior = await getPasskeyCredentialById(db, pending.credentialId);
  const cose = await ledgerCose(read, contractId, pending.credentialId);
  if (!cose) {
    if (prior && existing && prior.userId === existing.id) deleteWalletCredential(db, existing.id, prior.id);
    return deny();
  }
  const storedKey = cose.toString("base64url");
  if (prior && prior.userId !== existing?.id) return deny();
  const verified = await verifyAuthenticationResponse({
    response,
    expectedChallenge: pending.challenge,
    expectedOrigin: config.passkeyRpOrigins,
    expectedRPID: config.passkeyRpId,
    requireUserVerification: true,
    credential: {
      id: pending.credentialId,
      publicKey: Uint8Array.from(cose),
      counter: prior?.publicKey === storedKey ? prior.counter : 0,
    },
  }).catch(() => null);
  if (!verified?.verified) return deny();

  const obsolete: string[] = [];
  if (existing) {
    for (const row of await listPasskeyCredentialsByUserId(db, existing.id)) {
      if (row.id === pending.credentialId) continue;
      const key = credentialIdIsValid(row.id) ? await ledgerCose(read, contractId, row.id) : undefined;
      if (key?.toString("base64url") !== row.publicKey) obsolete.push(row.id);
    }
  }
  const session = await sessionForPasskeyKitWallet(db, contractId, {
    id: pending.credentialId, publicKey: storedKey, counter: verified.authenticationInfo.newCounter,
    obsolete, now,
  });
  clearWalletLoginFailure(db, buckets[0]!);
  return session;
}
