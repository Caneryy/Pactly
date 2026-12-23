import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { readWalletSigner } from "../src/auth/walletSigner.js";
import { verifyPactlyJwt } from "../src/auth/challenge.js";
import { PASSKEY_KIT_SECRET_MARKER, passkeyKitRailKeypair } from "../src/auth/passkeyKit.js";
import { RateLimitStore } from "../src/http/rateLimit.js";
import { getPasskeyCredentialById, getUserByWalletAddress, insertUser, upsertPasskeyCredential } from "../src/db/users.js";
import { FakeAuthenticator } from "./fakeAuthenticator.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

const wallet = StrKey.encodeContract(Buffer.alloc(32, 7));
const otherWallet = StrKey.encodeContract(Buffer.alloc(32, 9));
const base = "/auth/passkey-kit/session";

function postJson(app: ReturnType<typeof createApp>, path: string, body: unknown, ip = "192.0.2.1") {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

function fixture() {
  const database = openTestDatabase();
  const authenticator = new FakeAuthenticator();
  const signers = new Map<string, Uint8Array>([[authenticator.credentialIdBase64Url, authenticator.sec1PublicKey]]);
  const settings = { interrupted: false, now: Date.now() };
  const app = createApp(database.db, {
    rateLimit: { trustProxy: true, store: new RateLimitStore(), now: () => settings.now },
    walletLoginDeps: {
      now: () => settings.now,
      readSigner: async (contractId, id) => {
        if (settings.interrupted) throw new Error("Fixture RPC unavailable");
        return contractId === wallet ? signers.get(id) ?? null : null;
      },
    },
  });

  async function options(credentialId = authenticator.credentialIdBase64Url, contractId = wallet, ip?: string) {
    const result = await postJson(app, `${base}/options`, { contractId, credentialId }, ip);
    assert.equal(result.status, 200);
    return await result.json() as { loginId: string; options: { challenge: string } };
  }
  function verify(loginId: string, response: unknown, contractId = wallet, ip?: string, extra = {}) {
    return postJson(app, `${base}/verify`, { contractId, loginId, response, ...extra }, ip);
  }
  return { app, authenticator, database, signers, settings, options, verify,
    close: () => closeDatabase(database) };
}

test("wallet session requires a live signer and creates the rail only after a verified assertion", async () => {
  const f = fixture();
  try {
    assert.equal((await postJson(f.app, base, { contractId: wallet })).status, 404);
    assert.equal((await postJson(f.app, `${base}/verify`, { contractId: wallet })).status, 400);
    const rail = passkeyKitRailKeypair(wallet).publicKey();
    const { loginId, options } = await f.options();
    assert.equal(await getUserByWalletAddress(f.database.db, rail), undefined);
    const response = f.authenticator.createAuthenticationResponse(options.challenge);
    const accepted = await f.verify(loginId, response);
    assert.equal(accepted.status, 201);
    const body = await accepted.json() as { token: string; walletAddress: string; contractId: string };
    assert.equal(body.walletAddress, rail);
    assert.equal(body.contractId, wallet);
    assert.equal((await verifyPactlyJwt(body.token)).walletAddress, rail);
    const credential = await getPasskeyCredentialById(f.database.db, f.authenticator.credentialIdBase64Url);
    assert.equal(credential?.publicKey, f.authenticator.cosePublicKeyBase64Url);
    assert.equal(credential?.counter, 1);
    assert.equal(credential?.walletContract, wallet);
    assert.equal((await f.verify(loginId, response)).status, 401);
  } finally {
    f.close();
  }
});

test("wrong contract, expired challenge, wrong signer and RPC failures all fail closed", async () => {
  const f = fixture();
  try {
    const bound = await f.options();
    assert.equal((await f.verify(bound.loginId, f.authenticator.createAuthenticationResponse(bound.options.challenge), otherWallet)).status, 401);

    const expired = await f.options();
    f.settings.now += 5 * 60_000;
    assert.equal((await f.verify(expired.loginId, f.authenticator.createAuthenticationResponse(expired.options.challenge))).status, 401);
    const outsider = new FakeAuthenticator();
    const challenge = await f.options(outsider.credentialIdBase64Url);
    const refused = await f.verify(challenge.loginId, outsider.createAuthenticationResponse(challenge.options.challenge), wallet, undefined, {
      credential: { id: outsider.credentialIdBase64Url, publicKey: Buffer.from(outsider.sec1PublicKey).toString("base64url") },
    });
    assert.equal(refused.status, 401);
    assert.equal(await getPasskeyCredentialById(f.database.db, outsider.credentialIdBase64Url), undefined);

    const mismatched = await f.options();
    const forged = outsider.createAuthenticationResponse(mismatched.options.challenge, { credentialId: f.authenticator.credentialIdBase64Url });
    assert.equal((await f.verify(mismatched.loginId, forged)).status, 401);
    f.settings.now += 60_000;
    const offline = await f.options();
    f.settings.interrupted = true;
    assert.equal((await f.verify(offline.loginId, f.authenticator.createAuthenticationResponse(offline.options.challenge))).status, 503);
  } finally {
    f.close();
  }
});

test("verified sign-in migrates a legacy wallet and drops the credential removed from the contract", async () => {
  const f = fixture();
  try {
    const old = new FakeAuthenticator();
    await insertUser(f.database.db, {
      id: "legacy-wallet", displayName: "", walletAddress: wallet, encryptedSecret: PASSKEY_KIT_SECRET_MARKER, createdAt: 1,
    });
    await upsertPasskeyCredential(f.database.db, {
      id: old.credentialIdBase64Url, userId: "legacy-wallet", publicKey: old.cosePublicKeyBase64Url,
      transports: [], counter: 0, createdAt: 1,
    });
    const { loginId, options } = await f.options();
    assert.equal((await f.verify(loginId, f.authenticator.createAuthenticationResponse(options.challenge))).status, 201);
    assert.equal(await getUserByWalletAddress(f.database.db, wallet), undefined);
    assert.equal((await getUserByWalletAddress(f.database.db, passkeyKitRailKeypair(wallet).publicKey()))?.id, "legacy-wallet");
    assert.equal(await getPasskeyCredentialById(f.database.db, old.credentialIdBase64Url), undefined);
  } finally {
    f.close();
  }
});

test("failed verification is limited by both contract and IP and the waiting period expires", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 4; i += 1) {
      const attempt = await f.options();
      assert.equal((await f.verify(attempt.loginId, { id: "wrong" })).status, 401);
    }
    const sameWallet = await postJson(f.app, `${base}/options`, {
      contractId: wallet, credentialId: f.authenticator.credentialIdBase64Url,
    }, "192.0.2.2");
    assert.equal(sameWallet.status, 429);
    assert.equal(sameWallet.headers.get("Retry-After"), "60");
    const sameIp = await postJson(f.app, `${base}/options`, {
      contractId: otherWallet, credentialId: f.authenticator.credentialIdBase64Url,
    });
    assert.equal(sameIp.status, 429);
    f.settings.now += 60_000;
    await f.options();
  } finally {
    f.close();
  }
});

test("POST /auth/passkey-kit/submit refuses a missing envelope", async () => {
  const f = fixture();
  try {
    assert.equal((await postJson(f.app, "/auth/passkey-kit/submit", {})).status, 400);
  } finally {
    f.close();
  }
});

test("signer lookup reads approved instance and signer storage from the same ledger", async t => {
  const authenticator = new FakeAuthenticator();
  let wasm = config.passkeyWalletWasmHash;
  let expiry: xdr.ScVal = xdr.ScVal.scvVoid();
  const ledger = t.mock.method(rpc.Server.prototype, "getLedgerEntries", async (...keys: xdr.LedgerKey[]) => {
    assert.equal(keys.length, 3);
    const instance = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(wasm)), storage: null,
    }));
    const value = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Secp256r1"), xdr.ScVal.scvBytes(authenticator.sec1PublicKey),
      xdr.ScVal.scvVec([expiry]), xdr.ScVal.scvVec([xdr.ScVal.scvVoid()]),
    ]);
    const entry = (key: xdr.LedgerKey, val: xdr.ScVal) => {
      assert.equal(key.type, "contractData");
      if (key.type !== "contractData") throw new Error("Missing contract data key");
      return {
        key,
        liveUntilLedgerSeq: 100,
        lastModifiedLedgerSeq: 10,
        val: xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
          ...key.contractData, val, ext: xdr.ExtensionPoint.v0(),
        })),
      };
    };
    return { latestLedger: 20, entries: [entry(keys[0]!, instance), entry(keys[2]!, value)] };
  });
  assert.deepEqual(Buffer.from((await readWalletSigner(wallet, authenticator.credentialIdBase64Url))!), Buffer.from(authenticator.sec1PublicKey));
  assert.equal(ledger.mock.callCount(), 1);
  expiry = xdr.ScVal.scvU64(1n);
  assert.equal(await readWalletSigner(wallet, authenticator.credentialIdBase64Url), null);
  expiry = xdr.ScVal.scvVoid();
  wasm = "aa".repeat(32);
  assert.equal(await readWalletSigner(wallet, authenticator.credentialIdBase64Url), null);
});
