/**
 * Issue #364: email transport, verified addresses, EN/TR templates, calendar
 * attachments, unsubscribe preferences and bounce/complaint handling.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Keypair } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { getBookingById } from "../src/db/bookings.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile, sessionAssertion, sessionJwt } from "./helpers.js";
import { LogEmailTransport, HttpEmailTransport } from "../src/services/emailTransport.js";
import {
  buildBookingCalendarAttachment,
  confirmEmailAddress,
  EmailRateLimitError,
  EmailTokenError,
  getVerifiedEmail,
  handleEmailWebhook,
  InvalidEmailAddressError,
  isEmailUnsubscribed,
  listEmailNotices,
  acknowledgeEmailNotice,
  renderEmailTemplate,
  requestEmailVerification,
  sendEmailNotification,
  unsubscribeEmail,
} from "../src/services/emailNotifications.js";

const WALLET = "GEMAILWALLETTEST";
const NOW = 1_800_000_000;
const SLOT = Date.UTC(2026, 11, 28, 12, 0) / 1000;

function tokenFromVerification(transport: LogEmailTransport): string {
  const last = transport.sent[transport.sent.length - 1];
  assert.ok(last, "expected a verification email");
  const match = /token=([a-f0-9]+)/.exec(last.text);
  assert.ok(match, `expected a token link in: ${last.text}`);
  return match[1]!;
}

function unsubscribeTokenFrom(message: { headers?: Record<string, string>; text: string }): string {
  const header = message.headers?.["List-Unsubscribe"] ?? "";
  const match = /token=([a-f0-9]+)/.exec(header) ?? /token=([a-f0-9]+)/.exec(message.text);
  assert.ok(match, "expected an unsubscribe token");
  return match[1]!;
}

async function verifyAddress(db: Parameters<typeof requestEmailVerification>[0], email = "Ayse@Example.com", locale = "en") {
  const transport = new LogEmailTransport(() => {});
  await requestEmailVerification(db, transport, { walletAddress: WALLET, email, locale, now: NOW });
  const token = tokenFromVerification(transport);
  const confirmed = await confirmEmailAddress(db, token, NOW + 5);
  return { transport, confirmed };
}

test("verification email is sent, token is single-use, and rate limiting applies", async () => {
  const result = openTestDatabase();
  try {
    const transport = new LogEmailTransport(() => {});
    await assert.rejects(
      requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: "not-an-email", now: NOW }),
      InvalidEmailAddressError,
    );
    await requestEmailVerification(result.db, transport, {
      walletAddress: WALLET,
      email: "Ayse@Example.com",
      locale: "tr",
      now: NOW,
    });
    assert.equal(transport.sent.length, 1);
    const sent = transport.sent[0]!;
    assert.equal(sent.to, "Ayse@Example.com");
    assert.match(sent.subject, /doğrula/i);
    assert.match(sent.text, /\/email\/verify\?token=/);
    assert.match(sent.html, /<a href=/);

    const token = tokenFromVerification(transport);
    await assert.rejects(
      requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: "ayse@example.com", now: NOW + 10 }),
      EmailRateLimitError,
    );

    const confirmed = await confirmEmailAddress(result.db, token, NOW + 20);
    assert.equal(confirmed.email, "Ayse@Example.com");
    assert.equal(confirmed.locale, "tr");
    const row = await getVerifiedEmail(result.db, WALLET);
    assert.equal(row?.normalizedEmail, "ayse@example.com");
    assert.notEqual(row?.verifiedAt, null);

    // Single-use: the same token cannot confirm twice.
    await assert.rejects(confirmEmailAddress(result.db, token, NOW + 30), EmailTokenError);
    // Expired tokens are refused too.
    const transport2 = new LogEmailTransport(() => {});
    await requestEmailVerification(result.db, transport2, {
      walletAddress: "GOTHERWALLET",
      email: "other@example.com",
      now: NOW + 100,
    });
    const token2 = tokenFromVerification(transport2);
    await assert.rejects(confirmEmailAddress(result.db, token2, NOW + 100 + 24 * 60 * 60 + 1), EmailTokenError);
  } finally {
    closeDatabase(result);
  }
});

test("templates exist in English and Turkish with text and HTML", () => {
  const data = {
    shopName: "Marmara Kuaför",
    slotText: "Mon, Dec 28, 3:00 PM",
    bookingUrl: "https://pactly.test/bookings/b1",
    unsubscribeUrl: "https://pactly.test/email/unsubscribe?token=abc&kind=booking-locked",
    timezone: "Europe/Istanbul",
  };
  for (const kind of ["email-verification", "booking-locked", "booking-rescheduled", "booking-cancelled"] as const) {
    const en = renderEmailTemplate(kind, "en", data);
    const tr = renderEmailTemplate(kind, "tr", data);
    assert.ok(en.subject.length > 0 && en.text.length > 0 && en.html.includes("<"));
    assert.ok(tr.subject.length > 0 && tr.text.length > 0 && tr.html.includes("<"));
    assert.notEqual(en.subject, tr.subject);
  }
  assert.match(renderEmailTemplate("booking-cancelled", "tr", data).text, /iptal/i);
  assert.match(renderEmailTemplate("email-verification", "en", { ...data, confirmationUrl: "https://pactly.test/email/verify?token=x" }).text, /verify/i);
});

test("calendar attachments carry METHOD, time, shop and cancellation state", () => {
  const base = {
    bookingId: "booking-1",
    startsAt: SLOT,
    durationMinutes: 45,
    shopName: "Marmara Kuaför",
    timezone: "Europe/Istanbul",
    location: "Kadıköy",
    bookingUrl: "https://pactly.test/bookings/booking-1",
  };
  const locked = buildBookingCalendarAttachment("booking-locked", base);
  assert.equal(locked.contentType.includes("text/calendar"), true);
  assert.equal(locked.filename.endsWith(".ics"), true);
  assert.match(locked.content, /METHOD:REQUEST/);
  assert.match(locked.content, /STATUS:CONFIRMED/);
  assert.match(locked.content, /DTSTART:20261228T120000Z/);
  assert.match(locked.content, /DTEND:20261228T124500Z/);
  assert.match(locked.content, /X-WR-TIMEZONE:Europe\/Istanbul/);
  const cancelled = buildBookingCalendarAttachment("booking-cancelled", base);
  assert.match(cancelled.content, /METHOD:CANCEL/);
  assert.match(cancelled.content, /STATUS:CANCELLED/);
  const moved = buildBookingCalendarAttachment("booking-rescheduled", base);
  assert.match(moved.content, /SEQUENCE:1/);
});

test("notification sends with calendar attachment, unsubscribe header and per-kind preference", async () => {
  const result = openTestDatabase();
  try {
    const { transport } = await verifyAddress(result.db);
    transport.sent.length = 0;
    const sent = await sendEmailNotification(result.db, transport, {
      walletAddress: WALLET,
      kind: "booking-locked",
      shopName: "Marmara Kuaför",
      slotStartsAt: SLOT,
      durationMinutes: 45,
      timezone: "Europe/Istanbul",
      location: "Kadıköy",
      bookingId: "booking-1",
      bookingUrl: "https://pactly.test/bookings/booking-1",
    });
    assert.equal(sent, true);
    assert.equal(transport.sent.length, 1);
    const message = transport.sent[0]!;
    assert.equal(message.to, "Ayse@Example.com");
    assert.equal(message.attachments?.[0]?.filename, "pactly-booking-1.ics");
    assert.match(message.headers?.["List-Unsubscribe"] ?? "", /\/email\/unsubscribe\?token=/);
    assert.equal(message.headers?.["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    assert.match(message.text, /Unsubscribe/);
    assert.match(message.text, /Marmara Kuaför/);
    // Never leak private notes or wallets into notification text.
    assert.ok(!message.text.includes("GEMAILWALLETTEST"));

    const unsubToken = unsubscribeTokenFrom(message);
    await unsubscribeEmail(result.db, unsubToken, "booking-locked", NOW + 50);
    assert.equal(await isEmailUnsubscribed(result.db, WALLET, "booking-locked"), true);
    assert.equal(await isEmailUnsubscribed(result.db, WALLET, "booking-cancelled"), false);
    const afterUnsub = await sendEmailNotification(result.db, transport, {
      walletAddress: WALLET,
      kind: "booking-locked",
      shopName: "Marmara Kuaför",
      slotStartsAt: SLOT,
      durationMinutes: 45,
      timezone: "Europe/Istanbul",
      bookingId: "booking-1",
      bookingUrl: "https://pactly.test/bookings/booking-1",
    });
    assert.equal(afterUnsub, false);
    // A different kind still sends.
    const cancelledSent = await sendEmailNotification(result.db, transport, {
      walletAddress: WALLET,
      kind: "booking-cancelled",
      shopName: "Marmara Kuaför",
      slotStartsAt: SLOT,
      durationMinutes: 45,
      timezone: "Europe/Istanbul",
      bookingId: "booking-1",
      bookingUrl: "https://pactly.test/bookings/booking-1",
    });
    assert.equal(cancelledSent, true);
  } finally {
    closeDatabase(result);
  }
});

test("unverified addresses receive no notifications; unsubscribe token must exist", async () => {
  const result = openTestDatabase();
  try {
    const transport = new LogEmailTransport(() => {});
    await requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: "unverified@example.com", now: NOW });
    transport.sent.length = 0;
    const sent = await sendEmailNotification(result.db, transport, {
      walletAddress: WALLET,
      kind: "booking-locked",
      shopName: "Shop",
      slotStartsAt: SLOT,
      durationMinutes: 30,
      timezone: "UTC",
      bookingId: "b",
      bookingUrl: "https://pactly.test/bookings/b",
    });
    assert.equal(sent, false);
    assert.equal(transport.sent.length, 0);
    await assert.rejects(unsubscribeEmail(result.db, "not-a-real-token"), EmailTokenError);
  } finally {
    closeDatabase(result);
  }
});

test("bounce/complaint webhook disables the address and records an in-app notice", async () => {
  const result = openTestDatabase();
  try {
    const { transport } = await verifyAddress(result.db, "bounce@example.com");
    transport.sent.length = 0;
    const affected = await handleEmailWebhook(result.db, { type: "bounce", email: "BOUNCE@example.com", reason: "mailbox full" }, NOW + 10);
    assert.equal(affected.affected, 1);
    const row = await getVerifiedEmail(result.db, WALLET);
    assert.equal(row, undefined);
    assert.equal(await sendEmailNotification(result.db, transport, {
      walletAddress: WALLET,
      kind: "booking-locked",
      shopName: "Shop",
      slotStartsAt: SLOT,
      durationMinutes: 30,
      timezone: "UTC",
      bookingId: "b",
      bookingUrl: "https://pactly.test/bookings/b",
    }), false);

    const notices = await listEmailNotices(result.db, WALLET);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.kind, "bounce");
    assert.match(notices[0]?.message ?? "", /bounced/i);
    assert.equal(await acknowledgeEmailNotice(result.db, WALLET, notices[0]!.id, NOW + 20), true);
    assert.notEqual((await listEmailNotices(result.db, WALLET))[0]?.acknowledgedAt, null);

    await handleEmailWebhook(result.db, { type: "complaint", email: "bounce@example.com" }, NOW + 30);
    const complaintNotices = await listEmailNotices(result.db, WALLET);
    assert.equal(complaintNotices.length, 2);
    await assert.rejects(handleEmailWebhook(result.db, { type: "delivered", email: "bounce@example.com" }), /bounce|complaint/i);
    await assert.rejects(handleEmailWebhook(result.db, { type: "bounce", email: "bad" }), /invalid/i);
  } finally {
    closeDatabase(result);
  }
});

test("HTTP email transport forwards JSON with the configured secret and fails on non-2xx", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const transport = new HttpEmailTransport(
    "https://mail.example/send",
    "s3cret",
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("", { status: calls.length === 1 ? 202 : 500 });
    }) as typeof fetch,
  );
  const message = {
    to: "a@example.com",
    from: "b@example.com",
    subject: "Hi",
    text: "Text",
    html: "<p>Text</p>",
  };
  await transport.send(message);
  assert.equal(calls[0]?.url, "https://mail.example/send");
  assert.equal((calls[0]?.init?.headers as Record<string, string>)["x-pactly-email-secret"], "s3cret");
  assert.equal(JSON.parse(String(calls[0]?.init?.body)).subject, "Hi");
  await assert.rejects(transport.send(message), /HTTP 500/);
});

test("one wallet cannot send confirmation mail to more than the daily number of distinct addresses", async () => {
  const result = openTestDatabase();
  try {
    const transport = new LogEmailTransport(() => {});
    for (let index = 0; index < 5; index += 1) {
      await requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: `a${index}@example.com`, now: NOW + index });
    }
    await assert.rejects(
      requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: "a5@example.com", now: NOW + 10 }),
      EmailRateLimitError,
    );
    assert.equal(transport.sent.length, 5);
    // An address already used today may still be re-sent after its cooldown.
    await requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: "a0@example.com", now: NOW + 120 });
    // Another wallet has its own allowance, and the cap lifts after a day.
    await requestEmailVerification(result.db, transport, { walletAddress: "GOTHERWALLET", email: "a5@example.com", now: NOW + 10 });
    await requestEmailVerification(result.db, transport, { walletAddress: WALLET, email: "a5@example.com", now: NOW + 121 + 24 * 60 * 60 });
  } finally {
    closeDatabase(result);
  }
});

test("the email webhook route refuses every request without a configured secret and checks it otherwise", async () => {
  const result = openTestDatabase();
  const original = config.emailWebhookSecret;
  try {
    await verifyAddress(result.db, "bounce@example.com");
    const app = createApp(result.db, { emailTransport: new LogEmailTransport(() => {}) });
    const post = (headers: Record<string, string>) =>
      app.request("/webhooks/email/bounce", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ type: "bounce", email: "bounce@example.com" }),
      });

    config.emailWebhookSecret = "";
    assert.equal((await post({})).status, 503);
    assert.equal((await post({ "x-pactly-webhook-secret": "" })).status, 503);
    assert.notEqual(await getVerifiedEmail(result.db, WALLET), undefined, "the address is still enabled");

    config.emailWebhookSecret = "hook-secret";
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ "x-pactly-webhook-secret": "wrong" })).status, 401);
    assert.equal((await post({ "x-pactly-webhook-secret": "hook-secreT" })).status, 401);
    assert.notEqual(await getVerifiedEmail(result.db, WALLET), undefined);

    assert.equal((await post({ "x-pactly-webhook-secret": "hook-secret" })).status, 200);
    assert.equal(await getVerifiedEmail(result.db, WALLET), undefined);
  } finally {
    config.emailWebhookSecret = original;
    closeDatabase(result);
  }
});

test("a failing mail transport does not turn a completed decline into an error", async () => {
  const result = openTestDatabase();
  try {
    const providerWalletAddress = Keypair.random().publicKey();
    const providerProfileId = await seedProviderProfile(result, { walletAddress: providerWalletAddress });
    const bookingId = await seedBooking(result, { providerProfileId });
    const setup = new LogEmailTransport(() => {});
    await requestEmailVerification(result.db, setup, { walletAddress: providerWalletAddress, email: "shop@example.com", now: NOW });
    await confirmEmailAddress(result.db, tokenFromVerification(setup), NOW + 5);

    let attempts = 0;
    const app = createApp(result.db, {
      emailTransport: {
        send: async () => {
          attempts += 1;
          throw new Error("mail provider is down");
        },
      },
    });
    const response = await app.request(`/bookings/${bookingId}/decline`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await sessionJwt(providerWalletAddress)}`,
        "x-pactly-assertion": await sessionAssertion(providerWalletAddress),
        "content-type": "application/json",
      },
    });
    assert.equal(response.status, 200);
    assert.equal(attempts, 1);
    assert.notEqual((await getBookingById(result.db, bookingId))?.declinedAt, null);
  } finally {
    closeDatabase(result);
  }
});
