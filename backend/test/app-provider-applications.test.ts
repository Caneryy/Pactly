import { sessionJwt } from "./helpers.js";
/**
 * Story 4.1/4.2 at the HTTP boundary: a wallet applies to list its shop,
 * reads the application back, and an admin approves or rejects it. Driven
 * through `app.request(...)` like `app-providers.test.ts`; the admin env
 * fixture supplies two real admin wallets.
 */
import "./testConfigEnvAdmin.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { NON_RESOLVER_ADMIN_WALLET } from "./testConfigEnvAdmin.js";
import {
  closeDatabase,
  openTestDatabase,
  seedCategory,
  USDC_CHECK_UNAVAILABLE_WALLET_DEPS,
  USDC_MISSING_WALLET_DEPS,
  USDC_READY_WALLET_DEPS,
} from "./helpers.js";

const APPLICANT = "GAPPLICANTWALLETFORSTORY41TESTS";

function validApplication(categoryId: string) {
  return {
    name: "Atelier Test",
    title: "Barber · cut and beard",
    categoryId,
    location: "Kadıköy, Istanbul",
    serviceDescription: "Cut and beard in a two-chair shop, forty minutes, walk-ins welcome.",
    sessionFormat: "in_person",
    sessionLengthMinutes: 40,
    priceAmount: "20000000",
    depositRateBps: 2500,
    cancellationWindowHours: 6,
  };
}

async function bearer(walletAddress: string): Promise<{ authorization: string; "content-type": string }> {
  return { authorization: `Bearer ${await sessionJwt(walletAddress)}`, "content-type": "application/json" };
}

test("deposit preview matches the deposit stored on apply; out-of-range rate is 400", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-deposit-preview");
    const app = createApp(result.db);
    const headers = await bearer(APPLICANT);
    const priceAmount = "20000000";
    const depositRateBps = 2500;

    const preview = await app.request("/me/provider/application/deposit-preview", {
      method: "POST",
      headers,
      body: JSON.stringify({ priceAmount, depositRateBps, deposit: { amount: "1", asset: "USDC" } }),
    });
    assert.equal(preview.status, 200);
    const previewBody = (await preview.json()) as { deposit: { amount: string; asset: string } };
    assert.equal(previewBody.deposit.amount, "5000000");
    assert.equal(previewBody.deposit.asset, "USDC");

    const badRate = await app.request("/me/provider/application/deposit-preview", {
      method: "POST",
      headers,
      body: JSON.stringify({ priceAmount, depositRateBps: 0 }),
    });
    assert.equal(badRate.status, 400);
    const badBody = (await badRate.json()) as { code: string; details: Record<string, string> };
    assert.equal(badBody.code, "INVALID_APPLICATION");
    assert.equal(typeof badBody.details.depositRateBps, "string");

    const created = await app.request("/me/provider/application", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...validApplication(categoryId),
        priceAmount,
        depositRateBps,
        deposit: { amount: "999", asset: "USDC" },
      }),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as { application: { deposit: { amount: string } } };
    assert.equal(body.application.deposit.amount, previewBody.deposit.amount);
  } finally {
    closeDatabase(result);
  }
});

test("applying creates a pending application and an unlisted, unapproved profile (4.1 AC2/AC4)", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-apply");
    const app = createApp(result.db);
    const headers = await bearer(APPLICANT);

    const created = await app.request("/me/provider/application", {
      method: "POST",
      headers,
      body: JSON.stringify(validApplication(categoryId)),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as { application: { id: string; state: string; deposit: { amount: string }; profileId: string | null } };
    assert.equal(body.application.state, "pending");
    assert.equal(body.application.deposit.amount, "5000000");
    assert.ok(body.application.profileId);

    const own = await app.request("/me/provider", { headers });
    assert.equal(own.status, 200);
    assert.equal(((await own.json()) as { isApproved: boolean }).isApproved, false);

    const listed = await app.request("/providers");
    assert.equal(((await listed.json()) as { providers: unknown[] }).providers.length, 0);

    const readBack = await app.request("/me/provider/application", { headers });
    assert.equal(readBack.status, 200);
    assert.equal(((await readBack.json()) as { application: { id: string } }).application.id, body.application.id);

    const again = await app.request("/me/provider/application", {
      method: "POST",
      headers,
      body: JSON.stringify(validApplication(categoryId)),
    });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { code: string }).code, "APPLICATION_PENDING");
  } finally {
    closeDatabase(result);
  }
});

test("an invalid application is refused with per-field details and nothing is saved", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-invalid");
    const app = createApp(result.db);
    const headers = await bearer(APPLICANT);

    const response = await app.request("/me/provider/application", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...validApplication(categoryId), name: "A", sessionFormat: "telepathy", depositRateBps: 0 }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { code: string; details: Record<string, string> };
    assert.equal(body.code, "INVALID_APPLICATION");
    assert.ok(body.details.name);
    assert.ok(body.details.sessionFormat);
    assert.ok(body.details.depositRateBps);

    const none = await app.request("/me/provider/application", { headers });
    assert.equal(none.status, 404);
    assert.equal(((await none.json()) as { code: string }).code, "NO_APPLICATION");
    const own = await app.request("/me/provider", { headers });
    assert.equal(own.status, 404);
  } finally {
    closeDatabase(result);
  }
});

test("only an admin sees the queue; approving lists the profile immediately (4.2 AC1/AC3/AC5)", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-approve");
    const app = createApp(result.db, { usdcTrustlineDeps: USDC_READY_WALLET_DEPS });
    const applicant = await bearer(APPLICANT);
    const admin = await bearer(NON_RESOLVER_ADMIN_WALLET);

    const created = await app.request("/me/provider/application", { method: "POST", headers: applicant, body: JSON.stringify(validApplication(categoryId)) });
    const { application } = (await created.json()) as { application: { id: string } };

    const asApplicant = await app.request("/admin/applications", { headers: applicant });
    assert.equal(asApplicant.status, 404);
    assert.equal(((await asApplicant.json()) as { code: string }).code, "NOT_ADMIN");

    const queue = await app.request("/admin/applications", { headers: admin });
    assert.equal(queue.status, 200);
    const queued = (await queue.json()) as { applications: Array<{ id: string; walletAddress: string }> };
    assert.deepEqual(queued.applications.map((a) => a.id), [application.id]);
    assert.equal(queued.applications[0]!.walletAddress, APPLICANT);

    const approved = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "approve" }),
    });
    assert.equal(approved.status, 200);
    const approvedBody = (await approved.json()) as { application: { state: string; profileId: string | null } };
    assert.equal(approvedBody.application.state, "approved");
    // Discovery is bookable-only: the freshly approved shop needs one open
    // slot before it can appear in `/providers`.
    assert.ok(approvedBody.application.profileId);
    await replaceFutureSlots(result.db, approvedBody.application.profileId, [Math.floor(Date.now() / 1000) + 3600]);

    const listed = await app.request("/providers");
    const providers = ((await listed.json()) as { providers: Array<{ displayName: string }> }).providers;
    assert.equal(providers.length, 1);
    assert.equal(providers[0]!.displayName, "Atelier Test");

    const own = await app.request("/me/provider", { headers: applicant });
    assert.equal(((await own.json()) as { isApproved: boolean }).isApproved, true);

    const twice = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "approve" }),
    });
    assert.equal(twice.status, 409);

    const reapply = await app.request("/me/provider/application", { method: "POST", headers: applicant, body: JSON.stringify(validApplication(categoryId)) });
    assert.equal(reapply.status, 409);
    assert.equal(((await reapply.json()) as { code: string }).code, "ALREADY_A_PROVIDER");
  } finally {
    closeDatabase(result);
  }
});

test("approving a shop whose wallet cannot hold a deposit refuses, and leaves the application pending (issue #4)", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-approve-not-ready");
    const app = createApp(result.db, { usdcTrustlineDeps: USDC_MISSING_WALLET_DEPS });
    const applicant = await bearer(APPLICANT);
    const admin = await bearer(NON_RESOLVER_ADMIN_WALLET);

    const created = await app.request("/me/provider/application", { method: "POST", headers: applicant, body: JSON.stringify(validApplication(categoryId)) });
    const { application } = (await created.json()) as { application: { id: string } };

    const refused = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "approve" }),
    });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { code: string; message: string };
    assert.equal(body.code, "WALLET_CANNOT_HOLD_DEPOSIT");
    // Edge case: the admin's own screen says what is missing, and names
    // nothing about how a wallet holds an asset.
    assert.doesNotMatch(body.message, /trustline|issuer|SEP|XDR|Soroban/i, body.message);

    const stillPending = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "reject", reason: "Wallet not ready yet." }),
    });
    assert.equal(stillPending.status, 200, "the refusal never decided the application, so the admin can still decide it");

    const listed = await app.request("/providers");
    assert.equal(((await listed.json()) as { providers: unknown[] }).providers.length, 0, "and nothing was approved and listed");
  } finally {
    closeDatabase(result);
  }
});

test("approving while the wallet check cannot be reached is a retryable 503, not an approval (issue #4 edge case)", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-approve-check-down");
    const app = createApp(result.db, { usdcTrustlineDeps: USDC_CHECK_UNAVAILABLE_WALLET_DEPS });
    const applicant = await bearer(APPLICANT);
    const admin = await bearer(NON_RESOLVER_ADMIN_WALLET);

    const created = await app.request("/me/provider/application", { method: "POST", headers: applicant, body: JSON.stringify(validApplication(categoryId)) });
    const { application } = (await created.json()) as { application: { id: string } };

    const response = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "approve" }),
    });
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code: string; message: string };
    assert.equal(body.code, "WALLET_CHECK_UNAVAILABLE");
    assert.doesNotMatch(body.message, /Horizon|trustline|issuer|fetch failed/i, body.message);

    // The same decision, once the answer comes back, does approve.
    const readyApp = createApp(result.db, { usdcTrustlineDeps: USDC_READY_WALLET_DEPS });
    const retried = await readyApp.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "approve" }),
    });
    assert.equal(retried.status, 200);
    assert.equal(((await retried.json()) as { application: { state: string } }).application.state, "approved");
  } finally {
    closeDatabase(result);
  }
});

test("rejecting needs a reason, tells the applicant why, and lets them apply again (4.2 AC2/AC4)", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, "cat-reject");
    const app = createApp(result.db);
    const applicant = await bearer(APPLICANT);
    const admin = await bearer(NON_RESOLVER_ADMIN_WALLET);

    const created = await app.request("/me/provider/application", { method: "POST", headers: applicant, body: JSON.stringify(validApplication(categoryId)) });
    const { application } = (await created.json()) as { application: { id: string } };

    const noReason = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "reject" }),
    });
    assert.equal(noReason.status, 400);

    const rejected = await app.request(`/admin/applications/${application.id}/decide`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ outcome: "reject", reason: "Please add a real shop address." }),
    });
    assert.equal(rejected.status, 200);

    const own = await app.request("/me/provider/application", { headers: applicant });
    const ownBody = (await own.json()) as { application: { state: string; rejectionReason: string | null } };
    assert.equal(ownBody.application.state, "rejected");
    assert.equal(ownBody.application.rejectionReason, "Please add a real shop address.");

    const stillUnlisted = await app.request("/providers");
    assert.equal(((await stillUnlisted.json()) as { providers: unknown[] }).providers.length, 0);

    const reapply = await app.request("/me/provider/application", {
      method: "POST",
      headers: applicant,
      body: JSON.stringify({ ...validApplication(categoryId), title: "Barber · Moda shop" }),
    });
    assert.equal(reapply.status, 201);
    const reapplied = (await reapply.json()) as { application: { id: string; state: string } };
    assert.notEqual(reapplied.application.id, application.id);
    assert.equal(reapplied.application.state, "pending");

    const profile = await app.request("/me/provider", { headers: applicant });
    const profileBody = (await profile.json()) as { title: string; isApproved: boolean };
    assert.equal(profileBody.title, "Barber · Moda shop");
    assert.equal(profileBody.isApproved, false);

    const queue = await app.request("/admin/applications", { headers: admin });
    assert.equal(((await queue.json()) as { applications: unknown[] }).applications.length, 1);
  } finally {
    closeDatabase(result);
  }
});
