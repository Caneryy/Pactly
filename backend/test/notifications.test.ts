import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import { openTestDatabase, closeDatabase, seedBooking, seedProviderProfile } from "./helpers.js";
import {
  enqueueNotificationSync,
  getNotification,
  getNotificationPreferences,
  setNotificationPreference,
} from "../src/notifications/repository.js";
import { signUnsubscribeToken, verifyUnsubscribeToken } from "../src/notifications/unsubscribe.js";
import { processNotifications } from "../src/notifications/job.js";
import { createWebhookTransport, verifyWebhookSignature } from "../src/notifications/transports.js";
import { cancelBookingNotificationsSync } from "../src/notifications/bookingHooks.js";
import { notifications } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import type { DeliveryNotification, NotificationTransport } from "../src/notifications/types.js";

function fakeTransport(): { transport: NotificationTransport; delivered: DeliveryNotification[]; failUntil: { count: number } } {
  const delivered: DeliveryNotification[] = [];
  const failUntil = { count: 0 };
  return {
    delivered,
    failUntil,
    transport: {
      name: "fake",
      async deliver(notification) {
        if (failUntil.count > 0) {
          failUntil.count -= 1;
          throw new Error("simulated failure");
        }
        delivered.push(notification);
      },
    },
  };
}

test("notification is enqueued atomically with a booking state change and delivered once", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    result.db.transaction((tx) => {
      enqueueNotificationSync(tx, {
        recipientWallet: "GCLIENT",
        recipientAddress: "client@example.com",
        kind: "deposit_locked",
        bookingId,
        payload: { bookingId, kind: "deposit_locked" },
        dedupeKey: `deposit_locked:${bookingId}:funded`,
      });
    });
    // Duplicate insert for the same event is a no-op.
    const duplicate = enqueueNotificationSync(result.db, {
      recipientWallet: "GCLIENT",
      recipientAddress: "client@example.com",
      kind: "deposit_locked",
      bookingId,
      payload: { bookingId, kind: "deposit_locked" },
      dedupeKey: `deposit_locked:${bookingId}:funded`,
    });
    assert.equal(duplicate, undefined);

    const fake = fakeTransport();
    const first = await processNotifications(result.db, fake.transport, { now: Date.now() });
    assert.equal(first.delivered, 1);
    assert.equal(fake.delivered.length, 1);
    assert.equal(fake.delivered[0]?.payload.bookingId, bookingId);

    // Retrying the job never sends the same event twice.
    const second = await processNotifications(result.db, fake.transport, { now: Date.now() + 1000 });
    assert.equal(second.delivered, 0);
    assert.equal(fake.delivered.length, 1);
  } finally {
    closeDatabase(result);
  }
});

test("failed delivery backs off and is abandoned after the attempt limit", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    enqueueNotificationSync(result.db, {
      recipientWallet: "GCLIENT",
      recipientAddress: "client@example.com",
      kind: "released",
      bookingId,
      payload: { bookingId, kind: "released" },
      dedupeKey: `released:${bookingId}`,
    });
    const fake = fakeTransport();
    fake.failUntil.count = 10;

    const t0 = Date.now() + 10_000;
    const first = await processNotifications(result.db, fake.transport, { now: t0, maxAttempts: 3, backoffMs: 1000 });
    assert.equal(first.failed, 1);
    const rowsAfterFirst = await result.db.select().from(notifications).where(eq(notifications.bookingId, bookingId));
    assert.equal(rowsAfterFirst[0]?.state, "failed");
    assert.equal(rowsAfterFirst[0]?.nextAttemptAt, t0 + 1000);
    assert.equal(rowsAfterFirst[0]?.attempts, 1);

    // Not due yet.
    const notDue = await processNotifications(result.db, fake.transport, { now: t0 + 500, maxAttempts: 3, backoffMs: 1000 });
    assert.equal(notDue.failed, 0);
    assert.equal(notDue.abandoned, 0);

    await processNotifications(result.db, fake.transport, { now: t0 + 1000, maxAttempts: 3, backoffMs: 1000 });
    const final = await processNotifications(result.db, fake.transport, { now: t0 + 4000, maxAttempts: 3, backoffMs: 1000 });
    assert.equal(final.abandoned, 1);
    const row = await getNotification(result.db, rowsAfterFirst[0]!.id);
    assert.equal(row?.state, "abandoned");
  } finally {
    closeDatabase(result);
  }
});

test("preferences are honoured and the unsubscribe token is signed", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    const wallet = "GPREFERENCEWALLET";
    const view = await setNotificationPreference(result.db, wallet, "reminder", false);
    assert.equal(view.preferences.reminder, false);
    const relayed = await getNotificationPreferences(result.db, wallet);
    assert.equal(relayed.preferences.reminder, false);

    const suppressed = enqueueNotificationSync(result.db, {
      recipientWallet: wallet,
      recipientAddress: "client@example.com",
      kind: "reminder",
      bookingId,
      payload: { bookingId, kind: "reminder" },
      dedupeKey: `reminder:${bookingId}:${wallet}`,
    });
    assert.equal(suppressed, undefined);

    const token = signUnsubscribeToken(wallet, "reminder");
    const verified = verifyUnsubscribeToken(token);
    assert.deepEqual(verified, { walletAddress: wallet, kind: "reminder" });
    assert.equal(verifyUnsubscribeToken(`${token}x`), undefined);
    assert.equal(verifyUnsubscribeToken("bad.token"), undefined);
  } finally {
    closeDatabase(result);
  }
});

test("cancelled booking reminder is dropped and webhook signatures verify", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    enqueueNotificationSync(result.db, {
      recipientWallet: "GCLIENT",
      recipientAddress: "client@example.com",
      kind: "reminder",
      bookingId,
      payload: { bookingId, kind: "reminder" },
      dedupeKey: `reminder:${bookingId}:client`,
      nextAttemptAt: Date.now(),
    });
    cancelBookingNotificationsSync(result.db, bookingId);
    const rows = await result.db.select().from(notifications).where(eq(notifications.bookingId, bookingId));
    assert.equal(rows[0]?.state, "abandoned");
    const fake = fakeTransport();
    const run = await processNotifications(result.db, fake.transport, { now: Date.now() + 100_000 });
    assert.equal(run.delivered, 0);
    assert.equal(fake.delivered.length, 0);

    let capturedBody = "";
    const transport = createWebhookTransport({
      url: "https://example.test/hook",
      secret: "hook-secret",
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        capturedBody = String(init?.body ?? "");
        const signature = createHmac("sha256", "hook-secret").update(capturedBody).digest("hex");
        assert.equal(
          verifyWebhookSignature("hook-secret", capturedBody, `sha256=${signature}`),
          true,
        );
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });
    await transport.deliver({
      id: "n1",
      kind: "released",
      bookingId,
      recipientWallet: "GCLIENT",
      recipientAddress: "client@example.com",
      payload: { bookingId, kind: "released" },
    });
    assert.ok(capturedBody.includes(bookingId));
  } finally {
    closeDatabase(result);
  }
});

test("a recipient with no contact address is abandoned cleanly", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    enqueueNotificationSync(result.db, {
      recipientWallet: "GCLIENT",
      recipientAddress: null,
      kind: "reminder",
      bookingId,
      payload: { bookingId, kind: "reminder" },
      dedupeKey: `reminder:${bookingId}:noaddr`,
    });
    const run = await processNotifications(result.db, fakeTransport().transport, { now: Date.now() });
    assert.equal(run.abandoned, 1);
  } finally {
    closeDatabase(result);
  }
});

test("the webhook transport refuses to send without a secret, and an empty secret never verifies", async () => {
  let called = false;
  const transport = createWebhookTransport({
    url: "https://example.test/hook",
    secret: "",
    fetchImpl: (async () => {
      called = true;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch,
  });
  await assert.rejects(
    transport.deliver({
      id: "n1",
      kind: "released",
      bookingId: "b1",
      recipientWallet: "GCLIENT",
      recipientAddress: "client@example.com",
      payload: { bookingId: "b1", kind: "released" },
    }),
    /secret is not configured/,
  );
  assert.equal(called, false);

  const body = "{}";
  const emptyKeySignature = `sha256=${createHmac("sha256", "").update(body).digest("hex")}`;
  assert.equal(verifyWebhookSignature("", body, emptyKeySignature), false);
  const signature = `sha256=${createHmac("sha256", "hook-secret").update(body).digest("hex")}`;
  assert.equal(verifyWebhookSignature("hook-secret", body, signature), true);
  assert.equal(verifyWebhookSignature("other-secret", body, signature), false);
  assert.equal(verifyWebhookSignature("hook-secret", body, "sha256=short"), false);
});
