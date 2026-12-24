/**
 * The hash-chained audit log (issue #281): every money step and admin action
 * leaves an entry, in the same transaction as the change, and tampering shows.
 */
import { DISPUTE_RESOLVER_ADMIN_WALLET } from "./testConfigEnvAdmin.js";
import { sessionJwt } from "./helpers.js";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { Account, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { resetUsdcAssetCacheForTests } from "../src/anchor/usdc.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { processEvent } from "../src/chain/event-worker.js";
import { encryptSecret, signXdrForWallet } from "../src/custodial/keys.js";
import { insertAdminDecisionAuditSync, listAdminDecisionAudit } from "../src/db/adminDecisionAudit.js";
import {
  appendAuditEntrySync,
  auditedTransaction,
  getAuditHead,
  listAuditTrailForBooking,
  verifyAuditChain,
  type AuditEntryRow,
} from "../src/db/auditLog.js";
import { getBookingById, updateEscrowContractId, updateEscrowStateSync } from "../src/db/bookings.js";
import { insertCashOutSync } from "../src/db/cashOuts.js";
import { openDatabase } from "../src/db/client.js";
import { insertEscrowProcessedEventIfNew } from "../src/db/escrowProcessedEvents.js";
import { auditLog } from "../src/db/schema.js";
import { insertUser, upsertPasskeyCredential } from "../src/db/users.js";
import { processEscrowRow } from "../src/escrow/trustless-work/reconciler.js";
import type { EscrowAdapter } from "../src/escrow/interface.js";
import {
  approveAppointment,
  buildBalancePayment,
  cancelHold,
  completeAppointment,
  declineHold,
  fundDeposit,
  lockDeposit,
  markBalancePaidCash,
  openDispute,
  releaseDeposit,
  resolveBookingDispute,
  submitBalancePayment,
  submitSignedTransaction,
  type SubmitRole,
} from "../src/services/booking.js";
import { submitCashOut } from "../src/services/cashOut.js";
import { FakeAuthenticator } from "./fakeAuthenticator.js";
import {
  closeDatabase,
  FAKE_USDC,
  fakeChainEvent,
  openTestDatabase,
  seedBooking,
  seedCategory,
  seedProviderProfile,
  USDC_READY_WALLET_DEPS,
  type OpenDatabaseResult,
} from "./helpers.js";

const run = promisify(execFile);
const backendDir = fileURLToPath(new URL("../", import.meta.url));

let sequence = 0;
/** A decodable envelope with a hash of its own. */
function envelope(source = Keypair.random().publicKey()) {
  return new TransactionBuilder(new Account(source, String(sequence++)), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(300)
    .build();
}

function unsigned() {
  const transaction = envelope();
  return { unsignedXdr: transaction.toXDR(), txHash: Buffer.from(transaction.hash()).toString("hex") };
}

const adapter: EscrowAdapter = {
  deploy: async () => ({ contractId: StrKey.encodeContract(randomBytes(32)), ...unsigned() }),
  fund: async () => unsigned(),
  complete: async () => unsigned(),
  approve: async () => unsigned(),
  release: async () => unsigned(),
  startDispute: async () => unsigned(),
  resolveDispute: async () => unsigned(),
  submit: async () => ({ txHash: "ignored" }),
};

const confirmedPayment = {
  sendTransaction: async (tx: { hash(): Uint8Array }) =>
    ({ status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") }) as rpc.Api.SendTransactionResponse,
  waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as rpc.Api.GetTransactionResponse,
};

const allEntries = (result: OpenDatabaseResult): AuditEntryRow[] => result.db.select().from(auditLog).orderBy(auditLog.seq).all();
const actions = (result: OpenDatabaseResult): string[] => allEntries(result).map((entry) => entry.action);

async function seedParties(result: OpenDatabaseResult, options: { slotStartsAt?: number; balanceAmount?: string } = {}) {
  const client = Keypair.random().publicKey();
  const provider = Keypair.random().publicKey();
  const providerProfileId = await seedProviderProfile(result, { walletAddress: provider });
  const slotStartsAt = options.slotStartsAt ?? Math.floor(Date.now() / 1000) + 3600;
  const bookingId = await seedBooking(result, {
    providerProfileId,
    clientWalletAddress: client,
    slotStartsAt,
    balanceAmount: options.balanceAmount ?? "9000000",
  });
  return { client, provider, bookingId, slotStartsAt };
}

/** Records what the chain would have confirmed, without the reconciler. */
async function confirmed(result: OpenDatabaseResult, bookingId: string, lifecycleAction: "funded" | "completed" | "approved" | "disputed", ledgerSeq: string) {
  let contractId = (await getBookingById(result.db, bookingId))?.escrowContractId;
  if (!contractId) {
    contractId = StrKey.encodeContract(randomBytes(32));
    await updateEscrowContractId(result.db, bookingId, contractId);
  }
  updateEscrowStateSync(result.db, bookingId, "locked");
  await insertEscrowProcessedEventIfNew(result.db, {
    bookingId, contractId, lifecycleAction, amount: "1000000", ledgerSeq, isAnomaly: false, processedAt: Date.now(),
  });
}

function headers(token: string) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

test("every escrow step of a booking leaves an entry naming who did it", async () => {
  const result = openTestDatabase();
  try {
    const { client, provider, bookingId } = await seedParties(result);
    const submit = (built: { unsignedXdr: string }, role: SubmitRole) =>
      submitSignedTransaction(result.db, bookingId, built.unsignedXdr, role, adapter);

    const deploy = await lockDeposit(result.db, bookingId, adapter, { usdcTrustline: USDC_READY_WALLET_DEPS });
    assert.ok(!deploy.deployed);
    await submit(deploy, "client");
    await submit(await fundDeposit(result.db, bookingId, adapter), "client");
    await confirmed(result, bookingId, "funded", "1");
    await submit(await completeAppointment(result.db, bookingId, provider, adapter), "provider");
    await confirmed(result, bookingId, "completed", "2");
    await submit(await approveAppointment(result.db, bookingId, client, adapter), "client");
    await confirmed(result, bookingId, "approved", "3");
    const release = await releaseDeposit(result.db, bookingId, provider, adapter);
    assert.ok(release.status === "ready");
    await submit(release, "provider");

    const steps = allEntries(result);
    assert.deepEqual(
      steps.map((entry) => [entry.action, entry.role, entry.actorWallet]),
      [
        ["build.deploy", "client", client],
        ["submit.deploy", "client", client],
        ["build.fund", "client", client],
        ["submit.fund", "client", client],
        ["build.complete", "provider", provider],
        ["submit.complete", "provider", provider],
        ["build.approve", "client", client],
        ["submit.approve", "client", client],
        ["build.release", "provider", provider],
        ["submit.release", "provider", provider],
      ],
    );
    assert.ok(steps.every((entry) => entry.targetType === "booking" && entry.targetId === bookingId && entry.txHash));
    assert.equal(steps[0]!.txHash, deploy.txHash);
    assert.equal((await verifyAuditChain(result.db)).ok, true);
  } finally {
    closeDatabase(result);
  }
});

test("a dispute and its resolution are recorded without the words anyone wrote", async () => {
  const result = openTestDatabase();
  try {
    const { client, bookingId } = await seedParties(result, { slotStartsAt: Math.floor(Date.now() / 1000) - 60 });
    await confirmed(result, bookingId, "funded", "1");
    const dispute = await openDispute(result.db, bookingId, client, "disagreement", adapter, undefined, "Ayşe never came");
    await submitSignedTransaction(result.db, bookingId, dispute.unsignedXdr, "client", adapter);
    await confirmed(result, bookingId, "disputed", "2");
    const resolution = await resolveBookingDispute(result.db, bookingId, "refund-client", adapter, {
      adminWallet: DISPUTE_RESOLVER_ADMIN_WALLET,
      reason: "Spoke to Ayşe by phone",
    });
    await submitSignedTransaction(result.db, bookingId, resolution.unsignedXdr, "resolver", adapter);

    assert.deepEqual(actions(result), ["build.dispute", "submit.dispute", "build.resolve", "admin.resolve-dispute", "submit.resolve"]);
    assert.ok(!JSON.stringify(allEntries(result)).includes("Ayşe"));
    assert.equal((await listAdminDecisionAudit(result.db))[0]?.reason, "Spoke to Ayşe by phone");
  } finally {
    closeDatabase(result);
  }
});

test("balance payments, cash, cash-outs and released holds are recorded", async () => {
  const result = openTestDatabase();
  try {
    const paid = await seedParties(result);
    await confirmed(result, paid.bookingId, "funded", "1");
    const built = await buildBalancePayment(result.db, paid.bookingId, paid.client, {
      resolveUsdcAsset: async () => FAKE_USDC,
      getAccount: async (publicKey) => new Account(publicKey, "1"),
    });
    await submitBalancePayment(result.db, paid.bookingId, paid.client, built.unsignedXdr, confirmedPayment);

    const cash = await seedParties(result);
    await confirmed(result, cash.bookingId, "funded", "1");
    await markBalancePaidCash(result.db, cash.bookingId, cash.provider);
    // A refused repeat changes nothing, so it leaves nothing.
    await assert.rejects(markBalancePaidCash(result.db, cash.bookingId, cash.provider));

    const payout = envelope(cash.provider);
    const cashOutId = randomUUID();
    insertCashOutSync(result.db, {
      id: cashOutId, providerWalletAddress: cash.provider, anchorTransactionId: "anchor-1", treasuryAccount: "G", memo: "1", memoType: "id",
      amount: "5000000", fiatAmount: "20", fiatCurrency: "TRY", anchorStatus: "pending", status: "awaiting_signature",
      paymentBuiltHash: Buffer.from(payout.hash()).toString("hex"), createdAt: 1, updatedAt: 1,
    });
    await submitCashOut(result.db, cash.provider, cashOutId, payout.toXDR(), { submitPayment: confirmedPayment });

    const cancelled = await seedParties(result);
    await cancelHold(result.db, cancelled.bookingId, cancelled.client);
    const declined = await seedParties(result);
    await declineHold(result.db, declined.bookingId, declined.provider);

    assert.deepEqual(
      allEntries(result).map((entry) => [entry.action, entry.role, entry.targetId]),
      [
        ["build.balance", "client", paid.bookingId],
        ["balance.paid-platform", "client", paid.bookingId],
        ["balance.paid-cash", "provider", cash.bookingId],
        ["cash-out.sent", "provider", cashOutId],
        ["hold.cancelled", "client", cancelled.bookingId],
        ["hold.declined", "provider", declined.bookingId],
      ],
    );
    assert.equal(await getBookingById(result.db, cancelled.bookingId), undefined);
    assert.equal((await listAuditTrailForBooking(result.db, cancelled.bookingId)).length, 1, "the entry outlives the hold");
  } finally {
    closeDatabase(result);
  }
});

test("what either chain reader confirms is recorded once", async () => {
  const result = openTestDatabase();
  try {
    const { client, provider, bookingId } = await seedParties(result);
    const contractId = StrKey.encodeContract(randomBytes(32));
    const token = StrKey.encodeContract(randomBytes(32));
    result.sqlite.prepare("UPDATE bookings SET escrow_contract_id = ?, token_address = ? WHERE id = ?").run(contractId, token, bookingId);
    const booking = (await getBookingById(result.db, bookingId))!;
    const platform = Keypair.random().publicKey();
    const row = {
      network: "testnet", contractId, type: "single-release", engagementId: bookingId, status: "active", totalAmount: null, balance: "0.1",
      asset: null, lastLedgerSeq: "42", createdAt: "", updatedAt: "",
      snapshot: {
        title: "", description: "", engagementId: bookingId, platformFee: "0", amount: "0.1", trustline: { address: "", contractId: token },
        roles: {
          approvers: [client], serviceProviders: [provider], releaseSigners: [provider], receiver: provider,
          disputeResolvers: [platform], platform, admin: platform,
        },
        milestones: [{ description: "", approvalsTarget: 1 }],
      },
    } satisfies Parameters<typeof processEscrowRow>[4];
    assert.equal(await processEscrowRow(result.db, booking, provider, platform, row), "applied");
    await processEscrowRow(result.db, booking, provider, platform, { ...row, lastLedgerSeq: "43" });

    const event = fakeChainEvent({ bookingId, eventType: "released" });
    await processEvent(result.db, event);
    await processEvent(result.db, event);

    assert.deepEqual(allEntries(result).map((entry) => [entry.action, entry.role, entry.actorWallet]), [
      ["chain.funded", "system", null],
      ["chain.released", "system", null],
    ]);
  } finally {
    closeDatabase(result);
  }
});

test("a passkey confirmation and a server-side signature are recorded, under the request that caused them", async () => {
  const result = openTestDatabase();
  try {
    const keypair = Keypair.random();
    const wallet = keypair.publicKey();
    const userId = randomUUID();
    const authenticator = new FakeAuthenticator();
    await insertUser(result.db, { id: userId, displayName: "", walletAddress: wallet, encryptedSecret: encryptSecret(keypair.secret()), createdAt: 1 });
    await upsertPasskeyCredential(result.db, {
      id: authenticator.credentialIdBase64Url, userId, publicKey: authenticator.cosePublicKeyBase64Url, counter: 0, transports: ["internal"], createdAt: 1,
    });
    // Issue #288: /me/sign signs only what the signing policy allows; a
    // bounded trustline to the anchor's USDC is the simplest such envelope.
    const usdcIssuer = Keypair.random().publicKey();
    resetUsdcAssetCacheForTests();
    const tomlFetch = async () => new Response(`[[CURRENCIES]]\ncode="USDC"\nissuer="${usdcIssuer}"\n`);
    const app = createApp(result.db, { escrowAdapter: adapter, localDepositDeps: { tomlFetch } });
    const auth = headers(await sessionJwt(wallet));

    const options = (await (await app.request("/auth/assertion/options", { method: "POST", headers: auth, body: "{}" })).json()) as {
      assertionId: string;
      options: { challenge: string };
    };
    const verify = await app.request("/auth/assertion/verify", {
      method: "POST",
      headers: { ...auth, "x-request-id": "chosen-by-the-caller" },
      body: JSON.stringify({ assertionId: options.assertionId, response: authenticator.createAuthenticationResponse(options.options.challenge) }),
    });
    assert.equal(verify.status, 200);

    const transaction = new TransactionBuilder(new Account(wallet, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: new Asset("USDC", usdcIssuer), limit: "100" }))
      .setTimeout(300)
      .build();
    const signed = await app.request("/me/sign", { method: "POST", headers: auth, body: JSON.stringify({ unsignedXdr: transaction.toXDR() }) });
    assert.equal(signed.status, 200, await signed.clone().text());

    const [confirmation, signature] = allEntries(result);
    assert.deepEqual([confirmation?.action, confirmation?.role, confirmation?.actorWallet], ["confirm.passkey", "client", wallet]);
    assert.equal(confirmation?.requestId, verify.headers.get("x-request-id"));
    assert.notEqual(confirmation?.requestId, "chosen-by-the-caller");
    assert.deepEqual([signature?.action, signature?.role, signature?.actorWallet], ["sign.server", "server", wallet]);
    assert.equal(signature?.txHash, Buffer.from(transaction.hash()).toString("hex"));
    assert.deepEqual(JSON.parse(signature!.detail), { operations: ["changeTrust"] });
  } finally {
    closeDatabase(result);
  }
});

test("every admin action is recorded", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db, { escrowAdapter: adapter, usdcTrustlineDeps: USDC_READY_WALLET_DEPS });
    const admin = headers(await sessionJwt(DISPUTE_RESOLVER_ADMIN_WALLET));
    const call = async (method: string, path: string, body: unknown = {}) => {
      const response = await app.request(path, { method, headers: admin, body: JSON.stringify(body) });
      assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
      return response;
    };
    const { category } = (await (await call("POST", "/admin/categories", { name: "Barber", slug: "barber" })).json()) as { category: { id: string } };
    await call("PATCH", `/admin/categories/${category.id}/visibility`, { visible: false });
    await call("PATCH", `/admin/categories/${category.id}/visibility`, { visible: true });
    const shop = await seedProviderProfile(result, { categoryId: category.id, isApproved: true });
    await call("POST", `/admin/providers/${shop}/suspend`, { reason: "Complaint about Mehmet" });
    await call("POST", `/admin/providers/${shop}/unsuspend`);

    const created = await app.request("/me/provider/application", {
      method: "POST",
      headers: headers(await sessionJwt("GAPPLICANT")),
      body: JSON.stringify({
        name: "Atelier", title: "Barber", categoryId: await seedCategory(result), location: "Istanbul",
        serviceDescription: "Cut and beard in a two-chair shop, forty minutes, walk-ins welcome.", sessionFormat: "in_person",
        sessionLengthMinutes: 40, priceAmount: "20000000", depositRateBps: 2500, cancellationWindowHours: 6,
      }),
    });
    const { application } = (await created.json()) as { application: { id: string } };
    await call("PUT", `/admin/applications/${application.id}/note`, { note: "Call Mehmet" });
    await call("POST", `/admin/applications/${application.id}/decide`, { outcome: "approve" });

    assert.deepEqual(actions(result), [
      "admin.create-category",
      "admin.hide-category",
      "admin.show-category",
      "admin.suspend-provider",
      "admin.unsuspend-provider",
      "admin.note-application",
      "admin.approve-application",
    ]);
    assert.ok(allEntries(result).every((entry) => entry.actorWallet === DISPUTE_RESOLVER_ADMIN_WALLET && entry.role === "admin"));
    assert.ok(!JSON.stringify(allEntries(result)).includes("Mehmet"));
  } finally {
    closeDatabase(result);
  }
});

test("neither a change nor its entry survives without the other", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, provider } = await seedParties(result);
    await confirmed(result, bookingId, "funded", "1");
    assert.throws(() =>
      auditedTransaction(result.db, (tx) => {
        appendAuditEntrySync(tx, { actorWallet: "G", role: "client", action: "build.fund" });
        throw new Error("the change failed");
      }),
    );
    assert.equal(await getAuditHead(result.db), undefined);

    result.sqlite.exec("CREATE TRIGGER full BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await assert.rejects(markBalancePaidCash(result.db, bookingId, provider), /disk full/);
    assert.equal((await getBookingById(result.db, bookingId))?.balanceState, "unpaid");

    const keypair = Keypair.random();
    await insertUser(result.db, { id: "u", displayName: "", walletAddress: keypair.publicKey(), encryptedSecret: encryptSecret(keypair.secret()), createdAt: 1 });
    await assert.rejects(signXdrForWallet(result.db, keypair.publicKey(), envelope().toXDR()), /disk full/, "no signature without an entry");
  } finally {
    closeDatabase(result);
  }
});

function appendMany(result: OpenDatabaseResult, count: number) {
  auditedTransaction(result.db, (tx) => {
    for (let index = 0; index < count; index += 1) appendAuditEntrySync(tx, { actorWallet: `G${index}`, role: "client", action: "build.fund" });
  });
}

test("the database itself refuses to change, remove, replace or fork an entry", () => {
  const result = openTestDatabase();
  try {
    appendMany(result, 3);
    const exec = (sql: string) => () => result.sqlite.exec(sql);
    assert.throws(exec("UPDATE audit_log SET actor_wallet = 'X' WHERE seq = 2"), /append-only/);
    assert.throws(exec("DELETE FROM audit_log WHERE seq = 3"), /append-only/);
    const copy = (seq: string, prev: string) =>
      `INSERT OR REPLACE INTO audit_log SELECT ${seq}, actor_wallet, role, action, target_type, target_id, tx_hash, request_id, created_at, detail, ${prev}, 'forged' FROM audit_log WHERE seq = 2`;
    assert.throws(exec(copy("2", "prev_hash")), /does not extend the chain/);
    assert.throws(exec(copy("5", "(SELECT hash FROM audit_log WHERE seq = 3)")), /does not extend the chain/);
    assert.throws(exec(copy("4", "prev_hash")), /does not extend the chain/);
  } finally {
    closeDatabase(result);
  }
});

test("the verifier names the first broken entry, across batches", async () => {
  const result = openTestDatabase();
  try {
    appendMany(result, 1_100);
    assert.equal((await verifyAuditChain(result.db)).entries, 1_100);
    const recorded = (await getAuditHead(result.db))!;
    result.sqlite.exec("DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete");
    const tamper = async (sql: string, expected = recorded) => {
      result.sqlite.exec(`SAVEPOINT tamper; ${sql}`);
      const verdict = await verifyAuditChain(result.db, expected);
      result.sqlite.exec("ROLLBACK TO tamper; RELEASE tamper");
      return verdict.ok ? undefined : verdict.brokenAt;
    };
    assert.equal(await tamper("UPDATE audit_log SET actor_wallet = 'X' WHERE seq = 777"), 777);
    assert.equal(await tamper("UPDATE audit_log SET detail = '{ }' WHERE seq = 501"), 501);
    assert.equal(await tamper("DELETE FROM audit_log WHERE seq = 640"), 640);
    assert.equal(await tamper("DELETE FROM audit_log WHERE seq > 1000"), 1_001, "a restored backup is shorter than the recorded head");
    assert.equal(await tamper("", { seq: 900, hash: "0".repeat(64) }), 900, "a rebuilt chain has other hashes");
    assert.equal(await tamper(""), undefined);
  } finally {
    closeDatabase(result);
  }
});

test("separate processes writing at once still make one chain, and the command checks it", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "pactly-audit-")), "audit.db");
  closeDatabase(openDatabase(path));
  const tsx = ["--import", "tsx"];
  await Promise.all(
    ["GA", "GB", "GC"].map((actor) => run(process.execPath, [...tsx, "test/auditAppendWorker.ts", path, actor, "40"], { cwd: backendDir })),
  );

  const result = openDatabase(path);
  const head = (await getAuditHead(result.db))!;
  assert.equal(head.seq, 120);
  assert.equal(new Set(allEntries(result).map((entry) => entry.actorWallet)).size, 3);

  const verify = (...args: string[]) => run(process.execPath, [...tsx, "src/audit/verify.ts", "--db", path, ...args], { cwd: backendDir });
  assert.match((await verify("--expect", `${head.seq}:${head.hash}`)).stdout, /intact: 120 entries/);
  result.sqlite.exec("DROP TRIGGER audit_log_no_update; UPDATE audit_log SET role = 'admin' WHERE seq = 7");
  closeDatabase(result);
  await assert.rejects(verify(), (error: { code?: number; stderr?: string }) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr ?? "", /broken at entry 7/);
    return true;
  });
});

test("decisions made before the chain existed become its first entries and stay readable", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "pactly-audit-")), "old.db");
  const old = openDatabase(path);
  old.sqlite.exec(`
    DROP TABLE audit_log;
    INSERT INTO admin_decision_audit VALUES
      ('d2', 'GADMIN', 'resolve-dispute', 'booking-1', NULL, 2000),
      ('d1', 'GADMIN', 'reject-application', 'application-1', 'Mehmet has no licence', 1000);
  `);
  const before = await listAdminDecisionAudit(old.db);
  closeDatabase(old);

  closeDatabase(openDatabase(path));
  const result = openDatabase(path);
  try {
    assert.deepEqual(await listAdminDecisionAudit(result.db), before);
    const entries = allEntries(result);
    assert.deepEqual(entries.map((entry) => [entry.action, entry.targetType, entry.targetId, entry.createdAt]), [
      ["admin.reject-application", "application", "application-1", 1000],
      ["admin.resolve-dispute", "booking", "booking-1", 2000],
    ]);
    assert.ok(!JSON.stringify(entries).includes("Mehmet"));
    insertAdminDecisionAuditSync(result.db, { adminWallet: "GADMIN", action: "approve-application", targetId: "application-2", reason: null, decidedAt: 3000 });
    assert.deepEqual(await verifyAuditChain(result.db), { ok: true, entries: 3, head: await getAuditHead(result.db) });
  } finally {
    closeDatabase(result);
  }
});

test("admins read a booking's full trail and the head; a party gets a reduced one, a stranger nothing", async () => {
  const result = openTestDatabase();
  try {
    const { client, provider, bookingId } = await seedParties(result);
    const deploy = await lockDeposit(result.db, bookingId, adapter, { usdcTrustline: USDC_READY_WALLET_DEPS });
    assert.ok(!deploy.deployed);
    // Not tied to the booking by id, only by the transaction it signed.
    auditedTransaction(result.db, (tx) => {
      appendAuditEntrySync(tx, { actorWallet: client, role: "server", action: "sign.server", txHash: deploy.txHash });
      appendAuditEntrySync(tx, { actorWallet: client, role: "server", action: "sign.server", txHash: "another" });
    });

    const app = createApp(result.db, { escrowAdapter: adapter });
    const get = async (path: string, wallet: string) => {
      const response = await app.request(path, { headers: headers(await sessionJwt(wallet)) });
      return { status: response.status, body: (await response.json()) as { entries: Record<string, unknown>[]; head: unknown } };
    };
    const full = await get(`/admin/bookings/${bookingId}/audit`, DISPUTE_RESOLVER_ADMIN_WALLET);
    assert.deepEqual(full.body.entries.map((entry) => entry.action), ["build.deploy", "sign.server"]);
    assert.equal(full.body.entries[0]?.actorWallet, client);
    assert.deepEqual((await get("/admin/audit/head", DISPUTE_RESOLVER_ADMIN_WALLET)).body.head, await getAuditHead(result.db));

    for (const party of [client, provider]) {
      const own = await get(`/bookings/${bookingId}/audit`, party);
      assert.deepEqual(Object.keys(own.body.entries[0]!), ["action", "role", "txHash", "createdAt"]);
      assert.equal(own.body.entries.length, 2);
      assert.equal((await get(`/admin/bookings/${bookingId}/audit`, party)).status, 404);
      assert.equal((await get("/admin/audit/head", party)).status, 404);
    }
    assert.equal((await get(`/bookings/${bookingId}/audit`, Keypair.random().publicKey())).status, 404);
  } finally {
    closeDatabase(result);
  }
});
