/**
 * Sign-in and signing for Pactly — Stellar Passkey Kit, not a wallet app.
 *
 * Jury ask: https://github.com/stellar/passkey-kit
 * A passkey (Face ID / fingerprint) is the on-chain signer of a Soroban
 * smart wallet (`C…`). There is no Freighter, no seed phrase, no custodial
 * `G…` secret. The module keeps `getSession` / `signIn` / `signOut` /
 * `signXdr` / `Session` so every screen that already calls those keeps
 * compiling.
 */
import { PasskeyKit, MercuryIndexer, SignerKey } from "passkey-kit";
import { IndexedDBStorage } from "passkey-kit/storage";
import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { Transaction } from "@stellar/stellar-sdk";

import { ApiError, apiGet, apiPost } from "../api/client";
import { clearSession, readSession, writeSession, type StoredSession } from "../lib/pactlySession";
import { RPC_URL } from "./endpoints";

export const SESSION_STORAGE_KEY = "pactly.session";
const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
/** Canonical smart-wallet WASM (passkey-kit docs/deployments-2026-09-01.md). */
const WALLET_WASM_HASH = "97ce047884106b1c6c3bb40b8973cc48db1c4dad95c9e20462bf2c701daa764e";

export interface Session extends StoredSession {
  /**
   * Classic `G…` rail behind the Passkey Kit smart wallet. Face ID still
   * creates/connects a `C…` contract; deposits and lock need this account
   * (SEP-10 and Trustless Work are classic envelopes).
   */
  walletAddress: string;
  /** Smart-wallet identity used to reconstruct the deterministic G… rail
   * when a Vercel instance does not share another instance's /tmp DB. */
  passkeyContractId?: string;
}

export class SignInCancelledError extends Error {
  constructor() {
    super("The passkey prompt was closed before it finished.");
    this.name = "SignInCancelledError";
  }
}

let kitSingleton: PasskeyKit | undefined;
const storage = new IndexedDBStorage();

function passkeyRp(): { rpId: string; allowedOrigins: string[] } {
  if (typeof window === "undefined") {
    return { rpId: "localhost", allowedOrigins: ["http://localhost:5173"] };
  }
  const host = window.location.hostname;
  return {
    rpId: host === "127.0.0.1" ? "localhost" : host,
    allowedOrigins: [window.location.origin],
  };
}

function getKit(): PasskeyKit {
  if (!kitSingleton) {
    const rp = passkeyRp();
    kitSingleton = new PasskeyKit({
      rpcUrl: RPC_URL,
      networkPassphrase: NETWORK_PASSPHRASE,
      walletWasmHash: WALLET_WASM_HASH,
      rpId: rp.rpId,
      allowedOrigins: rp.allowedOrigins,
      requireUserVerification: true,
      storage,
    });
    normaliseSignerExpiration(kitSingleton);
  }
  return kitSingleton;
}

/**
 * passkey-kit 0.19.1 with @stellar/stellar-sdk 16.3.0: a signer created
 * without an expiration decodes its `Option<u64>` as `null`, but
 * `connectWallet` only skips the expiry check for `undefined` -- it then
 * compares `BigInt > null` (true) and crashes on `null.toString()`, so no
 * wallet can ever connect. Normalise the decoded value on the kit's own
 * signer reader until the kit handles `null` itself.
 */
function normaliseSignerExpiration(kit: PasskeyKit): void {
  const manager = (kit as unknown as { signerManager?: { getSigner: (key: unknown) => Promise<unknown> } }).signerManager;
  if (!manager || typeof manager.getSigner !== "function") {
    return;
  }
  const original = manager.getSigner.bind(manager);
  manager.getSigner = async (key: unknown) => {
    const value = (await original(key)) as { values?: unknown[] } | null;
    const inner = value?.values?.[1];
    if (Array.isArray(inner) && inner[0] === null) {
      inner[0] = undefined;
    }
    return value;
  };
}

export function parseStoredSession(raw: string | null): Session | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<Session>;
    if (typeof parsed.token !== "string" || typeof parsed.walletAddress !== "string") return undefined;
    // Early kit sessions used the `C…` contract as `sub`; drop those.
    if (parsed.walletAddress.startsWith("C")) return undefined;
    return {
      token: parsed.token,
      walletAddress: parsed.walletAddress,
      renewalToken: typeof parsed.renewalToken === "string" ? parsed.renewalToken : undefined,
      expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined,
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
      passkeyContractId: typeof parsed.passkeyContractId === "string" ? parsed.passkeyContractId : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Issue #271: storage lives in `lib/pactlySession`, mirrored to
 * localStorage so sign-in/out in one tab is reflected in the others via
 * the `storage` event, with upstream's renewable-session fields intact. */
export function getSession(): Session | undefined {
  return readSession();
}

export function saveSession(session: Session): void {
  writeSession(session);
}

export function clearStoredSession(): void {
  clearSession();
}

export function signOut(): void {
  const token = getSession()?.token;
  clearSession();
  if (token) void fetch("/api/auth/sign-out", { method: "POST", keepalive: true, headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
  getKit().disconnect();
}

function isCancelled(error: unknown): boolean {
  if (error instanceof SignInCancelledError) {
    return true;
  }
  return error instanceof Error && (error.name === "NotAllowedError" || error.name === "AbortError");
}

interface KitSessionResponse {
  token: string;
  walletAddress: string;
  contractId: string;
  renewalToken: string;
  expiresAt: number;
  sessionId: string;
}

interface KitSubmitResponse {
  hash: string;
}

async function issueSession(contractId: string, credentialId: string): Promise<Session> {
  const challenge = await apiPost<{ loginId: string; options: PublicKeyCredentialRequestOptionsJSON }>(
    "/auth/passkey-kit/session/options", { contractId, credentialId },
  );
  const response = await startAuthentication({ optionsJSON: challenge.options });
  const verified = await apiPost<KitSessionResponse>("/auth/passkey-kit/session/verify", {
    contractId, loginId: challenge.loginId, response,
  });
  return {
    token: verified.token,
    walletAddress: verified.walletAddress,
    passkeyContractId: verified.contractId,
    renewalToken: verified.renewalToken,
    expiresAt: verified.expiresAt,
    sessionId: verified.sessionId,
  };
}

async function connectExisting(): Promise<Session> {
  const kit = getKit();
  const indexer = MercuryIndexer.forNetwork({ rpc: kit.rpc }, NETWORK_PASSPHRASE);
  const connected = await kit.connectWallet({
    getWalletCandidates: indexer
      ? (keyId) => indexer.findWallets(SignerKey.Secp256r1(keyId))
      : undefined,
  });
  return issueSession(connected.contractId, connected.keyIdBase64);
}

async function createAndDeploy(): Promise<Session> {
  const policy = await apiGet<{ walletWasmHash: string }>("/auth/passkey-kit/config");
  if (policy.walletWasmHash !== WALLET_WASM_HASH) {
    throw new Error("This app and its wallet fee sponsor use different wallet builds.");
  }
  const kit = getKit();
  const created = await kit.createWallet("Pactly", "pactly-user");
  const submitted = await apiPost<KitSubmitResponse>("/auth/passkey-kit/submit", { xdr: created.signedTx });
  await kit.confirmWalletCreation(created, submitted.hash);
  await kit.connectWallet({ keyId: created.keyIdBase64 });
  return issueSession(created.contractId, created.keyIdBase64);
}

/**
 * Passkey prompt. Returning users reconnect the smart wallet; a first-time
 * user deploys one. Same tap either way — IndexedDB is checked first so a
 * new visitor is not asked to "log in" to a wallet they do not have.
 */
export async function signIn(): Promise<Session> {
  let session: Session;
  const stored = await storage.getAll();
  try {
    if (stored.length > 0) {
      session = await connectExisting();
    } else {
      session = await createAndDeploy();
    }
  } catch (error) {
    if (isCancelled(error)) {
      throw new SignInCancelledError();
    }
    if (stored.length > 0) {
      try {
        session = await createAndDeploy();
      } catch (createError) {
        throw isCancelled(createError) ? new SignInCancelledError() : createError;
      }
    } else {
      throw error;
    }
  }
  saveSession(session);
  return session;
}

async function signInvokeAuth(unsignedXdr: string): Promise<string> {
  const kit = getKit();
  if (!kit.contractId) {
    const session = getSession();
    if (session?.walletAddress) {
      await kit.connectWallet({ keyId: undefined });
    }
  }
  const tx = new Transaction(unsignedXdr, NETWORK_PASSPHRASE);
  let signedAny = false;
  for (const op of tx.operations) {
    if (op.type !== "invokeHostFunction") {
      continue;
    }
    const auth = op.auth;
    if (!auth || auth.length === 0) {
      continue;
    }
    const signed = [];
    for (const entry of auth) {
      signed.push(await kit.signAuthEntry(entry as never));
    }
    op.auth = signed as unknown as typeof auth;
    signedAny = true;
  }
  if (!signedAny) {
    throw new ApiError(
      {
        code: "PASSKEY_KIT_SIGN",
        message: "This booking step is a classic Stellar signature. Your passkey signs the smart wallet instead — the lock still needs a Soroban auth entry from Trustless Work.",
      },
      400,
    );
  }
  return tx.toXDR();
}

/**
 * Sign a backend-built envelope. Passkey Kit sessions use a `G…` rail, so
 * lock and SEP-10 go through `POST /me/sign`. A leftover `C…` session still
 * signs Soroban auth in the browser.
 */
export async function signXdr(unsignedXdr: string, walletAddress: string, assertionToken?: string): Promise<string> {
  let session = getSession();
  if (!session) {
    throw new ApiError({ code: "UNAUTHORIZED", message: "Your session ended. Sign in again to continue." }, 401);
  }
  if (walletAddress.startsWith("C")) {
    try {
      return await signInvokeAuth(unsignedXdr);
    } catch (error) {
      throw isCancelled(error) ? new SignInCancelledError() : error;
    }
  }
  // Sessions issued before the serverless rail fix did not persist the
  // C… contract id. Reconnect once to upgrade them instead of forcing the
  // user to clear storage and create another booking.
  if (!session.passkeyContractId) {
    session = await connectExisting();
    saveSession(session);
  }
  const activeSession = session;
  const sign = (confirmation?: string) => apiPost<{ signedXdr: string }>(
    "/me/sign",
    { unsignedXdr, passkeyContractId: activeSession.passkeyContractId },
    activeSession.token,
    { assertionToken: confirmation },
  );
  try {
    return (await sign(assertionToken)).signedXdr;
  } catch (error) {
    if (!(error instanceof ApiError) || !["ASSERTION_REQUIRED", "ASSERTION_STALE"].includes(error.code)) throw error;
    const fresh = await assertMoneyAction(activeSession);
    return (await sign(fresh)).signedXdr;
  }
}

interface MoneyAssertionOptionsResponse {
  assertionId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
}

async function requestMoneyAssertion(session: Session): Promise<string> {
  const { assertionId, options } = await apiPost<MoneyAssertionOptionsResponse>(
    "/auth/assertion/options",
    {},
    session.token,
  );
  const response = await startAuthentication({ optionsJSON: options });
  const { assertionToken } = await apiPost<{ assertionToken: string }>(
    "/auth/assertion/verify",
    { assertionId, response },
    session.token,
  );
  return assertionToken;
}

/**
 * Issue #13: a fresh passkey assertion before a money action, even while the
 * session is still valid. Returns the short-lived token the build route
 * requires; the browser prompt is what makes a morning session not enough
 * to move a deposit in the evening. A cancelled prompt throws
 * {@link SignInCancelledError} before any request is built, so the booking
 * is unchanged. A session issued before the credential was recorded (or one
 * whose credential row is gone) reconnects once to register it, then asks
 * again.
 */
export async function assertMoneyAction(session: Session): Promise<string> {
  try {
    return await requestMoneyAssertion(session);
  } catch (error) {
    if (error instanceof ApiError && error.code === "PASSKEY_NOT_REGISTERED") {
      try {
        const refreshed = await connectExisting();
        saveSession(refreshed);
        return await requestMoneyAssertion(refreshed);
      } catch (retryError) {
        throw isCancelled(retryError) ? new SignInCancelledError() : retryError;
      }
    }
    throw isCancelled(error) ? new SignInCancelledError() : error;
  }
}
