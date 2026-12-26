/**
 * Issue #278: enqueue notification rows for booking transitions, inside the
 * same transaction as the write that causes them, and schedule reminders as
 * durable messages instead of computing them only at list time.
 */
import { and, eq, inArray } from "drizzle-orm";

import type { Db, DbOrTx } from "../db/client.js";
import { availabilitySlots, bookings, notifications, providerProfiles } from "../db/schema.js";
import type { BookingRow } from "../db/bookings.js";
import type { NotificationKindValue } from "../db/schema.js";
import { cancelPendingRemindersSync, enqueueNotificationSync, BOOKING_CLIENT_EMAIL } from "./repository.js";

export interface TransitionNotificationContext {
  booking: BookingRow;
  providerAddress: string;
  action: string;
  escrowState: string | null;
  now: number;
}

function providerWalletFor(tx: DbOrTx, booking: BookingRow, fallback: string): string {
  const profile = tx
    .select({ walletAddress: providerProfiles.walletAddress })
    .from(providerProfiles)
    .where(eq(providerProfiles.id, booking.providerProfileId))
    .limit(1)
    .all()[0];
  return profile?.walletAddress ?? fallback;
}

function slotStartsAtFor(tx: DbOrTx, booking: BookingRow): number | undefined {
  if (!booking.slotId) return undefined;
  const slot = tx
    .select({ startsAt: availabilitySlots.startsAt })
    .from(availabilitySlots)
    .where(eq(availabilitySlots.id, booking.slotId))
    .limit(1)
    .all()[0];
  return slot?.startsAt;
}

function enqueueFor(
  tx: DbOrTx,
  input: {
    booking: BookingRow;
    recipientWallet: string;
    recipientAddress: string | null;
    kind: NotificationKindValue;
    action: string;
    now: number;
    nextAttemptAt?: number;
    coalesce?: boolean;
  },
): void {
  enqueueNotificationSync(tx, {
    recipientWallet: input.recipientWallet,
    recipientAddress: input.recipientAddress,
    kind: input.kind,
    bookingId: input.booking.id,
    payload: { bookingId: input.booking.id, kind: input.kind, action: input.action },
    dedupeKey: `${input.kind}:${input.booking.id}:${input.action}`,
    nextAttemptAt: input.nextAttemptAt,
    coalesce: input.coalesce,
    createdAt: input.now * 1000,
  });
}

/** Enqueues every notification a reconciler transition causes. Runs inside
 * the reconciler's own transaction so the message and the state change are
 * written atomically. */
export function enqueueTransitionNotificationsSync(tx: DbOrTx, context: TransitionNotificationContext): void {
  const { booking, providerAddress, action, escrowState, now } = context;
  const providerWallet = providerWalletFor(tx, booking, providerAddress);
  const nowMs = now * 1000;

  if (action === "funded") {
    enqueueFor(tx, {
      booking,
      recipientWallet: booking.clientWalletAddress,
      recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
      kind: "deposit_locked",
      action,
      now,
    });
    // Schedule the reminder as a durable message: due at T-24h (or right
    // away if the appointment is already closer than that).
    const startsAt = slotStartsAtFor(tx, booking);
    if (startsAt !== undefined) {
      const dueAt = Math.max(nowMs, (startsAt - 24 * 3600) * 1000);
      enqueueFor(tx, {
        booking,
        recipientWallet: booking.clientWalletAddress,
        recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
        kind: "reminder",
        action: "reminder-client",
        now,
        nextAttemptAt: dueAt,
        coalesce: true,
      });
      enqueueFor(tx, {
        booking,
        recipientWallet: providerWallet,
        recipientAddress: null,
        kind: "reminder",
        action: "reminder-provider",
        now,
        nextAttemptAt: dueAt,
        coalesce: true,
      });
    }
  } else if (action === "completed") {
    enqueueFor(tx, {
      booking,
      recipientWallet: booking.clientWalletAddress,
      recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
      kind: "approval_needed",
      action,
      now,
    });
  } else if (action === "disputed") {
    enqueueFor(tx, {
      booking,
      recipientWallet: booking.clientWalletAddress,
      recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
      kind: "dispute_opened",
      action,
      now,
    });
    enqueueFor(tx, {
      booking,
      recipientWallet: providerWallet,
      recipientAddress: null,
      kind: "dispute_opened",
      action,
      now,
    });
  } else if (action === "released") {
    enqueueFor(tx, {
      booking,
      recipientWallet: booking.clientWalletAddress,
      recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
      kind: "released",
      action,
      now,
    });
  } else if (action === "resolved") {
    const kind: NotificationKindValue = "dispute_resolved";
    enqueueFor(tx, {
      booking,
      recipientWallet: booking.clientWalletAddress,
      recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
      kind,
      action,
      now,
    });
    enqueueFor(tx, {
      booking,
      recipientWallet: providerWallet,
      recipientAddress: null,
      kind,
      action,
      now,
    });
  }

  if (escrowState === "refunded") {
    cancelPendingRemindersSync(tx, booking.id);
  }
}

/** Enqueues a hold-about-to-end message (when a hold is taken, scheduled at
 * expiry minus five minutes). */
export function scheduleHoldExpiringSync(tx: DbOrTx, bookingId: string, holdExpiresAt: number, now: number): void {
  const booking = tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1).all()[0];
  if (!booking) return;
  enqueueNotificationSync(tx, {
    recipientWallet: booking.clientWalletAddress,
    recipientAddress: booking.clientEmail ? BOOKING_CLIENT_EMAIL : null,
    kind: "hold_about_to_end",
    bookingId: booking.id,
    payload: { bookingId: booking.id, kind: "hold_about_to_end", state: "hold_taken" },
    dedupeKey: `hold_about_to_end:${booking.id}`,
    nextAttemptAt: Math.max(now * 1000, (holdExpiresAt - 300) * 1000),
    createdAt: now * 1000,
  });
}

/** Cancels pending reminder/hold messages when a booking is cancelled. */
export function cancelBookingNotificationsSync(tx: DbOrTx, bookingId: string): void {
  cancelPendingRemindersSync(tx, bookingId);
  tx.update(notifications)
    .set({ state: "abandoned", lastError: "booking_cancelled" })
    .where(
      and(
        eq(notifications.bookingId, bookingId),
        inArray(notifications.kind, ["hold_about_to_end", "slot_offered"]),
        inArray(notifications.state, ["pending", "failed"]),
      ),
    )
    .run();
}

/** Enqueues a "slot offered" message from the waitlist for a client whose
 * waitlisted date now has an open slot. Coalesces per booking/date. */
export function enqueueSlotOffered(
  db: Db,
  input: { bookingId: string; walletAddress: string; date: string; now?: number },
): string | undefined {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  return enqueueNotificationSync(db, {
    recipientWallet: input.walletAddress,
    recipientAddress: null,
    kind: "slot_offered",
    bookingId: input.bookingId,
    payload: { bookingId: input.bookingId, kind: "slot_offered", state: input.date },
    dedupeKey: `slot_offered:${input.bookingId}:${input.walletAddress}:${input.date}`,
    createdAt: now * 1000,
  });
}
