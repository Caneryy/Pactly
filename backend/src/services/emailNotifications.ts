/**
 * Email verification, notification templates, calendar attachments,
 * unsubscribe preferences and bounce/complaint handling (issue #364).
 *
 * The transactional email conventions from the existing release mailto stay
 * unchanged: no intake answers, private notes or wallet secrets are ever
 * included in an email.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import {
  emailAddresses,
  emailNotices,
  emailPreferences,
  type EmailAddressRow,
} from "../db/schema.js";
import { getBookingById } from "../db/bookings.js";
import { getProviderProfileById } from "../db/providerProfiles.js";
import { getSlotById } from "../db/availabilitySlots.js";
import { config } from "../config.js";
import type { EmailAttachment, EmailTransport, OutboundEmail } from "./emailTransport.js";
import { LogEmailTransport } from "./emailTransport.js";

export const EMAIL_TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const EMAIL_RESEND_COOLDOWN_SECONDS = 60;
/** The most distinct addresses one wallet may send a confirmation to in 24 hours. */
export const EMAIL_DISTINCT_ADDRESSES_PER_DAY = 5;

export type EmailTemplateKind =
  | "email-verification"
  | "booking-locked"
  | "booking-rescheduled"
  | "booking-cancelled";

export type NotificationKind = "booking-locked" | "booking-rescheduled" | "booking-cancelled";

export class InvalidEmailAddressError extends Error {
  constructor(message = "Enter a valid email address.") {
    super(message);
    this.name = "InvalidEmailAddressError";
  }
}

export class EmailRateLimitError extends Error {
  constructor(message = "A confirmation email was sent recently. Wait a minute before trying again.") {
    super(message);
    this.name = "EmailRateLimitError";
  }
}

export class EmailTokenError extends Error {
  constructor(message = "This email link is invalid or has expired.") {
    super(message);
    this.name = "EmailTokenError";
  }
}

export class EmailWebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailWebhookPayloadError";
  }
}

export function normalizeEmailAddress(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmailAddress(email: string): boolean {
  const normalized = normalizeEmailAddress(email);
  return normalized.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeIcsText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
}

function formatIcsTime(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

export interface EmailTemplateData {
  shopName: string;
  slotText: string;
  bookingUrl: string;
  confirmationUrl?: string;
  unsubscribeUrl?: string;
  timezone?: string;
  location?: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const ENGLISH = {
  verification: {
    subject: "Confirm your email for Pactly notifications",
    heading: "Confirm your email",
    body: "Confirm this email address to receive booking notifications for {shopName}.",
    cta: "Confirm email",
    footer: "If you did not ask for this, you can ignore this message.",
  },
  locked: {
    subject: "Booking confirmed: {shopName}",
    heading: "Your booking is confirmed",
    body: "Your deposit is locked for {shopName} at {slotText} ({timezone}).",
    footer: "The calendar file is attached.",
  },
  rescheduled: {
    subject: "Booking moved: {shopName}",
    heading: "Your booking has moved",
    body: "Your booking with {shopName} is now at {slotText} ({timezone}). The updated calendar file is attached.",
    footer: "Your deposit and escrow contract did not change.",
  },
  cancelled: {
    subject: "Booking cancelled: {shopName}",
    heading: "Your booking was cancelled",
    body: "Your booking with {shopName} at {slotText} ({timezone}) was cancelled. The calendar update is attached.",
    footer: "No deposit was taken from you for a cancelled unpaid hold.",
  },
  unsubscribe: "Unsubscribe from these emails",
  viewBooking: "View booking",
};

const TURKISH = {
  verification: {
    subject: "Pactly bildirimleri için e-postanı doğrula",
    heading: "E-postanı doğrula",
    body: "{shopName} için rezervasyon bildirimlerini almak üzere bu e-posta adresini doğrula.",
    cta: "E-postayı doğrula",
    footer: "Bu isteği sen yapmadıysan bu mesajı yok sayabilirsin.",
  },
  locked: {
    subject: "Rezervasyon onaylandı: {shopName}",
    heading: "Rezervasyonun onaylandı",
    body: "{shopName} için {slotText} ({timezone}) randevunun depozitosu kilitlendi.",
    footer: "Takvim dosyası ekte.",
  },
  rescheduled: {
    subject: "Rezervasyon taşındı: {shopName}",
    heading: "Rezervasyonun taşındı",
    body: "{shopName} ile rezervasyonun artık {slotText} ({timezone}). Güncel takvim dosyası ekte.",
    footer: "Depoziton ve emanet sözleşmen değişmedi.",
  },
  cancelled: {
    subject: "Rezervasyon iptal edildi: {shopName}",
    heading: "Rezervasyonun iptal edildi",
    body: "{shopName} ile {slotText} ({timezone}) randevun iptal edildi. Takvim güncellemesi ekte.",
    footer: "Ödenmemiş ve iptal edilen rezervasyon için senden depozito alınmadı.",
  },
  unsubscribe: "Bu e-postalardan çık",
  viewBooking: "Rezervasyonu görüntüle",
};

function fill(template: string, data: EmailTemplateData): string {
  return template
    .replace(/\{shopName\}/g, data.shopName)
    .replace(/\{slotText\}/g, data.slotText)
    .replace(/\{timezone\}/g, data.timezone ?? "UTC");
}

function templateParts(kind: EmailTemplateKind) {
  switch (kind) {
    case "email-verification":
      return { key: "verification" as const, needsUnsubscribe: false };
    case "booking-locked":
      return { key: "locked" as const, needsUnsubscribe: true };
    case "booking-rescheduled":
      return { key: "rescheduled" as const, needsUnsubscribe: true };
    case "booking-cancelled":
      return { key: "cancelled" as const, needsUnsubscribe: true };
  }
}

/** Renders English or Turkish text + HTML for one notification. */
export function renderEmailTemplate(
  kind: EmailTemplateKind,
  locale: string,
  data: EmailTemplateData,
): RenderedEmail {
  const turkish = locale.toLowerCase().startsWith("tr");
  const dict = turkish ? TURKISH : ENGLISH;
  const { key, needsUnsubscribe } = templateParts(kind);
  const copy = dict[key];
  const subject = fill(copy.subject, data);
  const heading = fill(copy.heading, data);
  const body = fill(copy.body, data);
  const cta = key === "verification" ? ("cta" in copy ? copy.cta : dict.viewBooking) : dict.viewBooking;
  const ctaUrl = key === "verification" ? (data.confirmationUrl ?? data.bookingUrl) : data.bookingUrl;
  const footer = fill(copy.footer, data);

  const textLines = [heading, "", body, "", `${cta}: ${ctaUrl}`];
  if (key === "verification" && data.confirmationUrl) {
    textLines.push("", data.confirmationUrl);
  }
  if (needsUnsubscribe && data.unsubscribeUrl) {
    textLines.push("", `${dict.unsubscribe}: ${data.unsubscribeUrl}`);
  }
  textLines.push("", footer);

  const htmlParts = [
    `<h1>${escapeHtml(heading)}</h1>`,
    `<p>${escapeHtml(body)}</p>`,
    `<p><a href="${escapeHtml(ctaUrl)}">${escapeHtml(cta)}</a></p>`,
    `<p>${escapeHtml(footer)}</p>`,
  ];
  if (needsUnsubscribe && data.unsubscribeUrl) {
    htmlParts.push(`<p><a href="${escapeHtml(data.unsubscribeUrl)}">${escapeHtml(dict.unsubscribe)}</a></p>`);
  }

  return {
    subject,
    text: textLines.join("\n"),
    html: `<div>${htmlParts.join("\n")}</div>`,
  };
}

export interface CalendarBookingData {
  bookingId: string;
  startsAt: number;
  durationMinutes: number;
  shopName: string;
  timezone: string;
  location?: string;
  bookingUrl: string;
}

export function buildBookingCalendarAttachment(
  kind: NotificationKind,
  booking: CalendarBookingData,
): EmailAttachment {
  const method = kind === "booking-cancelled" ? "CANCEL" : "REQUEST";
  const end = booking.startsAt + booking.durationMinutes * 60;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pactly//Bookings//EN",
    `METHOD:${method}`,
    `X-WR-TIMEZONE:${booking.timezone}`,
    "BEGIN:VEVENT",
    `UID:pactly-${booking.bookingId}@pactly.test`,
    `DTSTAMP:${formatIcsTime(Math.floor(Date.now() / 1000))}`,
    `DTSTART:${formatIcsTime(booking.startsAt)}`,
    `DTEND:${formatIcsTime(end)}`,
    `SUMMARY:${escapeIcsText(`${booking.shopName}${kind === "booking-cancelled" ? " (cancelled)" : ""}`)}`,
    `LOCATION:${escapeIcsText(booking.location ?? "")}`,
    `DESCRIPTION:${escapeIcsText(`${booking.timezone} · ${booking.bookingUrl}`)}`,
    `URL:${booking.bookingUrl}`,
    `STATUS:${kind === "booking-cancelled" ? "CANCELLED" : "CONFIRMED"}`,
    "SEQUENCE:1",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return {
    filename: `pactly-${booking.bookingId}.ics`,
    contentType: `text/calendar; charset=utf-8; method=${method}`,
    content: lines.join("\r\n"),
  };
}

function unsubscribeUrlFor(token: string, kind: NotificationKind): string {
  const base = config.emailPublicBaseUrl.replace(/\/$/, "");
  return `${base}/email/unsubscribe?token=${encodeURIComponent(token)}&kind=${encodeURIComponent(kind)}`;
}

function verificationUrlFor(token: string): string {
  const base = config.emailPublicBaseUrl.replace(/\/$/, "");
  return `${base}/email/verify?token=${encodeURIComponent(token)}`;
}

/** Sends a confirmation link to a new address. The token is single-use. */
export async function requestEmailVerification(
  db: Db,
  transport: EmailTransport,
  input: { walletAddress: string; email: string; locale?: string; now?: number },
): Promise<{ expiresAt: number }> {
  if (!isValidEmailAddress(input.email)) {
    throw new InvalidEmailAddressError();
  }
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const normalized = normalizeEmailAddress(input.email);
  const existingRows = await db
    .select()
    .from(emailAddresses)
    .where(and(eq(emailAddresses.walletAddress, input.walletAddress), eq(emailAddresses.normalizedEmail, normalized)))
    .limit(1);
  const existing = existingRows[0];
  if (existing?.lastSentAt && now - existing.lastSentAt < EMAIL_RESEND_COOLDOWN_SECONDS) {
    throw new EmailRateLimitError();
  }
  const recentRows = await db
    .select({ id: emailAddresses.id, lastSentAt: emailAddresses.lastSentAt })
    .from(emailAddresses)
    .where(eq(emailAddresses.walletAddress, input.walletAddress));
  const recentOthers = recentRows.filter(
    (row) => row.id !== existing?.id && row.lastSentAt !== null && now - row.lastSentAt < 24 * 60 * 60,
  );
  if (recentOthers.length >= EMAIL_DISTINCT_ADDRESSES_PER_DAY) {
    throw new EmailRateLimitError("Too many confirmation emails were requested today. Try again tomorrow.");
  }
  const token = randomBytes(24).toString("hex");
  const expiresAt = now + EMAIL_TOKEN_TTL_SECONDS;
  const locale = input.locale ?? existing?.locale ?? "en";
  if (existing) {
    await db
      .update(emailAddresses)
      .set({
        email: input.email.trim(),
        locale,
        confirmationToken: token,
        tokenExpiresAt: expiresAt,
        verifiedAt: null,
        lastSentAt: now,
        disabledAt: null,
        disabledReason: null,
      })
      .where(eq(emailAddresses.id, existing.id));
  } else {
    await db.insert(emailAddresses).values({
      id: randomUUID(),
      walletAddress: input.walletAddress,
      email: input.email.trim(),
      normalizedEmail: normalized,
      locale,
      confirmationToken: token,
      tokenExpiresAt: expiresAt,
      verifiedAt: null,
      createdAt: now,
      lastSentAt: now,
      disabledAt: null,
      disabledReason: null,
      unsubscribeToken: randomBytes(24).toString("hex"),
    });
  }
  const confirmationUrl = verificationUrlFor(token);
  const rendered = renderEmailTemplate("email-verification", locale, {
    shopName: "Pactly",
    slotText: "",
    bookingUrl: config.emailPublicBaseUrl,
    confirmationUrl,
    timezone: "UTC",
  });
  await transport.send({
    to: input.email.trim(),
    from: config.emailFrom,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
  });
  return { expiresAt };
}

/** Confirms a pending address from its single-use token. */
export async function confirmEmailAddress(
  db: Db,
  token: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ walletAddress: string; email: string; locale: string }> {
  if (!token) throw new EmailTokenError();
  const rows = await db.select().from(emailAddresses).where(eq(emailAddresses.confirmationToken, token)).limit(1);
  const row = rows[0];
  if (!row || row.disabledAt !== null || row.tokenExpiresAt === null || row.tokenExpiresAt < now) {
    throw new EmailTokenError();
  }
  await db
    .update(emailAddresses)
    .set({ verifiedAt: now, confirmationToken: null, tokenExpiresAt: null })
    .where(eq(emailAddresses.id, row.id));
  return { walletAddress: row.walletAddress, email: row.email, locale: row.locale };
}

export async function isEmailUnsubscribed(db: Db, walletAddress: string, kind: NotificationKind): Promise<boolean> {
  const rows = await db
    .select()
    .from(emailPreferences)
    .where(
      and(eq(emailPreferences.walletAddress, walletAddress), inArray(emailPreferences.kind, [kind, "*"])),
    )
    .limit(1);
  return rows.length > 0;
}

/** Applies an unsubscribe link token, optionally for just one kind. */
export async function unsubscribeEmail(
  db: Db,
  token: string,
  kind?: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ walletAddress: string; email: string; kind: string }> {
  if (!token) throw new EmailTokenError();
  const rows = await db.select().from(emailAddresses).where(eq(emailAddresses.unsubscribeToken, token)).limit(1);
  const row = rows[0];
  if (!row) throw new EmailTokenError();
  const prefKind = kind && kind.trim() !== "" ? kind.trim() : "*";
  await db
    .insert(emailPreferences)
    .values({ walletAddress: row.walletAddress, kind: prefKind, unsubscribedAt: now })
    .onConflictDoUpdate({
      target: [emailPreferences.walletAddress, emailPreferences.kind],
      set: { unsubscribedAt: now },
    });
  return { walletAddress: row.walletAddress, email: row.email, kind: prefKind };
}

export async function getVerifiedEmail(db: Db, walletAddress: string): Promise<EmailAddressRow | undefined> {
  const rows = await db
    .select()
    .from(emailAddresses)
    .where(
      and(
        eq(emailAddresses.walletAddress, walletAddress),
        sql`${emailAddresses.verifiedAt} IS NOT NULL`,
        sql`${emailAddresses.disabledAt} IS NULL`,
      ),
    )
    .limit(1);
  return rows[0];
}

export interface SendNotificationInput {
  walletAddress: string;
  kind: NotificationKind;
  shopName: string;
  slotStartsAt: number;
  durationMinutes: number;
  timezone: string;
  location?: string;
  bookingId: string;
  bookingUrl: string;
  locale?: string;
}

/** Sends one verified notification with template, unsubscribe link/header
 * and (for booking notifications) a calendar attachment. Returns false when
 * there is no verified, enabled, subscribed address. */
export async function sendEmailNotification(
  db: Db,
  transport: EmailTransport,
  input: SendNotificationInput,
): Promise<boolean> {
  const address = await getVerifiedEmail(db, input.walletAddress);
  if (!address) return false;
  if (await isEmailUnsubscribed(db, input.walletAddress, input.kind)) return false;
  const locale = input.locale ?? address.locale ?? "en";
  const slotText = new Date(input.slotStartsAt * 1000).toLocaleString(locale.toLowerCase().startsWith("tr") ? "tr-TR" : "en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: input.timezone,
  });
  const unsubscribeUrl = unsubscribeUrlFor(address.unsubscribeToken, input.kind);
  const rendered = renderEmailTemplate(input.kind, locale, {
    shopName: input.shopName,
    slotText,
    bookingUrl: input.bookingUrl,
    unsubscribeUrl,
    timezone: input.timezone,
    location: input.location,
  });
  const attachment = buildBookingCalendarAttachment(input.kind, {
    bookingId: input.bookingId,
    startsAt: input.slotStartsAt,
    durationMinutes: input.durationMinutes,
    shopName: input.shopName,
    timezone: input.timezone,
    location: input.location,
    bookingUrl: input.bookingUrl,
  });
  const message: OutboundEmail = {
    to: address.email,
    from: config.emailFrom,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    headers: {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    attachments: [attachment],
  };
  await transport.send(message);
  return true;
}

/** Loads the booking and sends a notification to its client and provider
 * wallets (each only when they have a verified, subscribed address). */
export async function notifyBooking(
  db: Db,
  transport: EmailTransport,
  kind: NotificationKind,
  bookingId: string,
): Promise<number> {
  const booking = await getBookingById(db, bookingId);
  if (!booking) return 0;
  const profile = await getProviderProfileById(db, booking.providerProfileId);
  if (!profile) return 0;
  const slot = booking.slotId ? await getSlotById(db, booking.slotId) : undefined;
  const startsAt = slot?.startsAt ?? booking.cancelDeadline;
  const base = config.emailPublicBaseUrl.replace(/\/$/, "");
  let sent = 0;
  const recipients = [booking.clientWalletAddress, profile.walletAddress];
  for (const walletAddress of new Set(recipients)) {
    const ok = await sendEmailNotification(db, transport, {
      walletAddress,
      kind,
      shopName: profile.displayName || profile.title || "Pactly",
      slotStartsAt: startsAt,
      durationMinutes: profile.sessionLengthMinutes,
      timezone: profile.timezone ?? profile.timeZone ?? "UTC",
      location: profile.location,
      bookingId: booking.id,
      bookingUrl: `${base}/bookings/${booking.id}`,
    });
    if (ok) sent += 1;
  }
  return sent;
}

export interface EmailWebhookPayload {
  type: string;
  email: string;
  reason?: string;
}

/** Handles a provider bounce/complaint webhook: disables the matching
 * address so no more mail is sent, and records an in-app notice for each
 * affected wallet. */
export async function handleEmailWebhook(
  db: Db,
  payload: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ affected: number }> {
  if (typeof payload !== "object" || payload === null) {
    throw new EmailWebhookPayloadError("Webhook body must be a JSON object.");
  }
  const raw = payload as Record<string, unknown>;
  const type = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
  const email = typeof raw.email === "string" ? raw.email : "";
  if (type !== "bounce" && type !== "complaint") {
    throw new EmailWebhookPayloadError('Webhook type must be "bounce" or "complaint".');
  }
  if (!email || !isValidEmailAddress(email)) {
    throw new EmailWebhookPayloadError("Webhook email is invalid.");
  }
  const reason = typeof raw.reason === "string" ? raw.reason : type;
  const normalized = normalizeEmailAddress(email);
  const rows = await db.select().from(emailAddresses).where(eq(emailAddresses.normalizedEmail, normalized));
  if (rows.length === 0) return { affected: 0 };
  for (const row of rows) {
    await db
      .update(emailAddresses)
      .set({ disabledAt: now, disabledReason: reason })
      .where(eq(emailAddresses.id, row.id));
    await db.insert(emailNotices).values({
      id: randomUUID(),
      walletAddress: row.walletAddress,
      email: row.email,
      kind: type,
      message:
        type === "bounce"
          ? `Email to ${row.email} bounced. Notifications to this address are paused.`
          : `Email to ${row.email} was marked as spam. Notifications to this address are paused.`,
      createdAt: now,
      acknowledgedAt: null,
    });
  }
  return { affected: rows.length };
}

export async function listEmailNotices(db: Db, walletAddress: string): Promise<typeof emailNotices.$inferSelect[]> {
  return db.select().from(emailNotices).where(eq(emailNotices.walletAddress, walletAddress));
}

export async function acknowledgeEmailNotice(db: Db, walletAddress: string, noticeId: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const result = await db
    .update(emailNotices)
    .set({ acknowledgedAt: now })
    .where(and(eq(emailNotices.id, noticeId), eq(emailNotices.walletAddress, walletAddress)));
  return result.changes > 0;
}
