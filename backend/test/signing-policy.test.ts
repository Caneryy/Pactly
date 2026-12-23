import "./testConfigEnv.js";
import { sessionAssertion, sessionJwt } from "./helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, BASE_FEE, Keypair, Networks, Operation, StrKey, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { createApp } from "../src/app.js";
import { issueMoneyAssertionToken } from "../src/auth/assertion.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { encryptSecret } from "../src/custodial/keys.js";
import { cashOuts, custodialSignatureAudit } from "../src/db/schema.js";
import { insertUser } from "../src/db/users.js";
import { RateLimitStore } from "../src/http/rateLimit.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

const wallet = Keypair.random();
const issuer = Keypair.random();
const anchor = Keypair.random();
const anchorDomain = "tr-mock-anchor.fly.dev";
const treasury = Keypair.random().publicKey();
const usdc = new Asset("USDC", issuer.publicKey());
const tomlFetch = async () => new Response(`
WEB_AUTH_ENDPOINT="https://${anchorDomain}/auth"
SIGNING_KEY="${anchor.publicKey()}"
[[CURRENCIES]]
code="USDC"
issuer="${issuer.publicKey()}"
`);

function build(operation: ReturnType<typeof Operation.payment>, source = wallet.publicKey()) {
  return new TransactionBuilder(new Account(source, "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(300)
    .build();
}

async function fixture() {
  const result = openTestDatabase();
  await insertUser(result.db, {
    id: "wallet-for-signing-test", displayName: "Test wallet", walletAddress: wallet.publicKey(),
    encryptedSecret: encryptSecret(wallet.secret()), createdAt: 1,
  });
  const app = createApp(result.db, { localDepositDeps: { tomlFetch }, rateLimit: { store: new RateLimitStore() } });
  const token = await sessionJwt(wallet.publicKey());
  function sign(unsignedXdr: string, assertionToken?: string, passkeyContractId?: string) {
    return app.request("/me/sign", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        ...(assertionToken ? { "x-pactly-assertion": assertionToken } : {}),
      },
      body: JSON.stringify({ unsignedXdr, passkeyContractId }),
    });
  }
  return { ...result, sign };
}

test("signs only a wallet-bound anchor challenge and its configured credit asset", async () => {
  const result = await fixture();
  try {
    const challenge = WebAuth.buildChallengeTx(
      anchor, wallet.publicKey(), anchorDomain, 300, Networks.TESTNET, anchorDomain,
    );
    assert.equal((await result.sign(challenge)).status, 200);
    const foreignChallenge = WebAuth.buildChallengeTx(
      anchor, Keypair.random().publicKey(), anchorDomain, 300, Networks.TESTNET, anchorDomain,
    );
    assert.equal((await result.sign(foreignChallenge)).status, 403);
    const trustline = build(Operation.changeTrust({ asset: usdc, limit: "100" }));
    assert.equal((await result.sign(trustline.toXDR())).status, 200);
    const otherAsset = build(Operation.changeTrust({ asset: new Asset("OTHER", issuer.publicKey()), limit: "100" }));
    assert.equal((await result.sign(otherAsset.toXDR())).status, 403);
    const unknownContract = StrKey.encodeContract(Buffer.alloc(32, 7));
    const wrongContract = await result.sign(trustline.toXDR(), undefined, unknownContract);
    assert.equal(wrongContract.status, 403);
    assert.equal((await wrongContract.json() as { code: string }).code, "SIGNING_WALLET_MISMATCH");
    const audit = await result.db.select().from(custodialSignatureAudit);
    assert.deepEqual(audit.map(entry => entry.classification), ["anchor_challenge", "usdc_trustline"]);
    assert.ok(audit.every(entry => entry.walletAddress === wallet.publicKey() && /^[a-f0-9]{64}$/.test(entry.transactionHash)));
  } finally {
    closeDatabase(result);
  }
});

test("requires a fresh matching confirmation and the stored hash for a cash out", async () => {
  const result = await fixture();
  try {
    const payment = build(Operation.payment({ destination: treasury, asset: usdc, amount: "9" }));
    const hash = Buffer.from(payment.hash()).toString("hex");
    await result.db.insert(cashOuts).values({
      id: "cash-out", providerWalletAddress: wallet.publicKey(), anchorTransactionId: "fixture-cash-out",
      treasuryAccount: treasury, memo: "1", amount: "90000000", fiatAmount: "300", fiatCurrency: "TRY",
      anchorStatus: "pending", paymentBuiltHash: hash, createdAt: 1, updatedAt: 1,
    });
    const missing = await result.sign(payment.toXDR());
    assert.equal(missing.status, 403);
    assert.equal((await missing.json() as { code: string }).code, "ASSERTION_REQUIRED");
    const other = await sessionAssertion(issuer.publicKey());
    const stale = await result.sign(payment.toXDR(), other);
    assert.equal(stale.status, 403);
    const matching = await sessionAssertion(wallet.publicKey());
    const different = build(Operation.payment({ destination: treasury, asset: usdc, amount: "10" }));
    assert.equal((await result.sign(different.toXDR(), matching)).status, 403);
    assert.equal((await result.sign(payment.toXDR(), matching)).status, 200);
    const bumped = TransactionBuilder.buildFeeBumpTransaction(wallet, "100", payment, Networks.TESTNET);
    assert.equal((await result.sign(bumped.toXDR(), matching)).status, 200);
    const unknown = TransactionBuilder.buildFeeBumpTransaction(wallet, "100", different, Networks.TESTNET);
    assert.equal((await result.sign(unknown.toXDR(), matching)).status, 403);
    const audit = await result.db.select().from(custodialSignatureAudit);
    assert.deepEqual(audit.map(entry => entry.classification), ["cash_out", "cash_out"]);
  } finally {
    closeDatabase(result);
  }
});
