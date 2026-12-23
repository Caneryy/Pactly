/** Issue #278: notification queue storage and preferences. */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { and, asc, eq, inArray, lte } from "drizzle-orm";

import { config } from "../config.js";
import type { Db, DbOrTx } from "../db/client.js";
import {
  NOTIFICATION_KINDS,
  notificationPreferences,
  notifications,
  type NotificationKindValue,
  type NotificationState,
} from "../db/schema.js";
import type { NotificationPayload } from "./types.js";

/** Stored in `notifications.recipient_address` instead of a client's email:
 * the address is read from the booking at delivery time, so the queue never
 * holds a plain copy and the booking's retention rules still apply. */
export const BOOKING_CLIENT_EMAIL = "booking:client-email";

export type NotificationRow = typeof notifications.$inferSelect;

export interface EnqueueNotificationInput {
  recipientWallet: string;
  recipientAddress?: string | null;
  kind: NotificationKindValue;
  bookingId: string;
  payload: NotificationPayload | Record<string, unknown>;
  dedupeKey: string;
  /** UTC epoch milliseconds. */
  nextAttemptAt?: number;
  /** Coalesce into an existing pending row for the same booking + kind. */
  coalesce?: boolean;
  createdAt?: number;
}

/** Checks the recipient's preference for this kind (defaults to enabled). */
export function isKindEnabledSync(db: DbOrTx, walletAddress: string, kind: NotificationKindValue): boolean {
  const row = db
    .select()
    .from(notificationPreferences)
    .where(and(eq(notificationPreferences.walletAddress, walletAddress), eq(notificationPreferences.kind, kind)))
    .limit(1)
    .all()[0];
  return row ? Boolean(row.enabled) : true;
}

/** Synchronous enqueue, meant to be called inside the same transaction as
 * the change that causes the notification. Returns the new row id, or
 * `undefined` when suppressed by preference or deduplication. */
export function enqueueNotificationSync(db: DbOrTx, input: EnqueueNotificationInput): string | undefined {
  if (!isKindEnabledSync(db, input.recipientWallet, input.kind)) {
    return undefined;
  }
  const now = input.createdAt ?? Date.now();
  const nextAttemptAt = input.nextAttemptAt ?? now;
  if (input.coalesce) {
    const existing = db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.bookingId, input.bookingId),
          eq(notifications.kind, input.kind),
          inArray(notifications.state, ["pending", "failed"]),
        ),
      )
      .limit(1)
      .all()[0];
    if (existing) {
      db.update(notifications)
        .set({ payload: JSON.stringify(input.payload), nextAttemptAt })
        .where(eq(notifications.id, existing.id))
        .run();
      return existing.id;
    }
  }
  const id = randomUUID();
  const result = db
    .insert(notifications)
    .values({
      id,
      recipientWallet: input.recipientWallet,
      recipientAddress: input.recipientAddress ?? null,
      kind: input.kind,
      bookingId: input.bookingId,
      payload: JSON.stringify(input.payload),
      state: "pending",
      attempts: 0,
      nextAttemptAt,
      dedupeKey: input.dedupeKey,
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  return result.changes > 0 ? id : undefined;
}

export async function enqueueNotification(db: Db, input: EnqueueNotificationInput): Promise<string | undefined> {
  return enqueueNotificationSync(db, input);
}

/** Cancels pending reminders for a cancelled booking so they are dropped. */
export function cancelPendingRemindersSync(db: DbOrTx, bookingId: string, reason = "booking_cancelled"): void {
  db.update(notifications)
    .set({ state: "abandoned", lastError: reason })
    .where(
      and(
        eq(notifications.bookingId, bookingId),
        eq(notifications.kind, "reminder"),
        inArray(notifications.state, ["pending", "failed"]),
      ),
    )
    .run();
}

export async function cancelPendingReminders(db: Db, bookingId: string, reason?: string): Promise<void> {
  cancelPendingRemindersSync(db, bookingId, reason);
}

export async function listDueNotifications(
  db: Db,
  now: number,
  limit = 50,
): Promise<NotificationRow[]> {
  const rows = await db
    .select()
    .from(notifications)
    .where(
      and(
        inArray(notifications.state, ["pending", "failed"]),
        lte(notifications.nextAttemptAt, now),
      ),
    )
    .orderBy(asc(notifications.nextAttemptAt), asc(notifications.createdAt));
  return rows.slice(0, limit);
}

export async function getNotification(db: Db, id: string): Promise<NotificationRow | undefined> {
  return (await db.select().from(notifications).where(eq(notifications.id, id)).limit(1))[0];
}

export interface NotificationPreferencesView {
  walletAddress: string;
  preferences: Record<NotificationKindValue, boolean>;
}

export async function getNotificationPreferences(db: Db, walletAddress: string): Promise<NotificationPreferencesView> {
  const rows = await db
    .select()
    .from(notificationPreferences)
    .where(eq(notificationPreferences.walletAddress, walletAddress));
  const preferences = Object.fromEntries(
    NOTIFICATION_KINDS.map((kind) => [kind, true]),
  ) as Record<NotificationKindValue, boolean>;
  for (const row of rows) {
    if ((NOTIFICATION_KINDS as readonly string[]).includes(row.kind)) {
      preferences[row.kind as NotificationKindValue] = Boolean(row.enabled);
    }
  }
  return { walletAddress, preferences };
}

export async function setNotificationPreference(
  db: Db,
  walletAddress: string,
  kind: string,
  enabled: boolean,
  now = Date.now(),
): Promise<NotificationPreferencesView> {
  if (!(NOTIFICATION_KINDS as readonly string[]).includes(kind)) {
    throw new TypeError(`Unknown notification kind "${kind}"`);
  }
  const existing = await db
    .select()
    .from(notificationPreferences)
    .where(and(eq(notificationPreferences.walletAddress, walletAddress), eq(notificationPreferences.kind, kind)))
    .limit(1);
  if (existing.length > 0) {
    await db
      .update(notificationPreferences)
      .set({ enabled, updatedAt: now })
      .where(and(eq(notificationPreferences.walletAddress, walletAddress), eq(notificationPreferences.kind, kind)));
  } else {
    await db.insert(notificationPreferences).values({ walletAddress, kind, enabled, updatedAt: now });
  }
  return getNotificationPreferences(db, walletAddress);
}

// ---------------------------------------------------------------------------
// Signed unsubscribe link
// ---------------------------------------------------------------------------

function unsubscribeSecret(): Uint8Array {
  return new TextEncoder().encode(`pactly-notification-unsubscribe:${config.pactlyAuthSigningSecret}`);
}

export function signUnsubscribeToken(walletAddress: string, kind: NotificationKindValue): string {
  const payload = Buffer.from(JSON.stringify({ wallet: walletAddress, kind }), "utf8").toString("base64url");
  const signature = createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export interface VerifiedUnsubscribe {
  walletAddress: string;
  kind: NotificationKindValue;
}

export function verifyUnsubscribeToken(token: string): VerifiedUnsubscribe | undefined {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return undefined;
  const expected = createHmac("sha256", unsubscribeSecret()).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    return undefined;
  }
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      wallet?: unknown;
      kind?: unknown;
    };
    if (typeof parsed.wallet !== "string" || typeof parsed.kind !== "string") return undefined;
    if (!(NOTIFICATION_KINDS as readonly string[]).includes(parsed.kind)) return undefined;
    return { walletAddress: parsed.wallet, kind: parsed.kind as NotificationKindValue };
  } catch {
    return undefined;
  }
}

export function buildUnsubscribeUrl(walletAddress: string, kind: NotificationKindValue, baseUrl = ""): string {
  const token = signUnsubscribeToken(walletAddress, kind);
  return `${baseUrl}/notifications/unsubscribe?token=${encodeURIComponent(token)}`;
}

export function parsePayload(row: NotificationRow): NotificationPayload {
  try {
    return JSON.parse(row.payload) as NotificationPayload;
  } catch {
    return { bookingId: row.bookingId, kind: row.kind as NotificationKindValue };
  }
}

export type { NotificationState };
