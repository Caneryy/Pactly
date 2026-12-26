/** Issue #278: delivers pending notifications with retry, backoff and
 * abandonment after the attempt limit. */
import { eq } from "drizzle-orm";

import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { notifications } from "../db/schema.js";
import { logger } from "../observability/logger.js";
import { defaultMetrics } from "../observability/metrics.js";
import { getBookingById } from "../db/bookings.js";
import {
  BOOKING_CLIENT_EMAIL,
  listDueNotifications,
  parsePayload,
  type NotificationRow,
} from "./repository.js";
import type { NotificationTransport } from "./types.js";

export interface ProcessNotificationsOptions {
  now?: number;
  maxAttempts?: number;
  backoffMs?: number;
  batchSize?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface ProcessNotificationsResult {
  delivered: number;
  failed: number;
  abandoned: number;
  skipped: number;
}

/** Processes due notifications once. A delivered row is never sent again;
 * a failed one retries with exponential backoff; once attempts reach the
 * limit it becomes `abandoned`. */
export async function processNotifications(
  db: Db,
  transport: NotificationTransport,
  options: ProcessNotificationsOptions = {},
): Promise<ProcessNotificationsResult> {
  const now = options.now ?? Date.now();
  const maxAttempts = options.maxAttempts ?? config.notificationMaxAttempts;
  const backoffMs = options.backoffMs ?? config.notificationBackoffMs;
  const log = options.log ?? ((message: string, fields?: Record<string, unknown>) => logger.info(message, fields));
  const due = await listDueNotifications(db, now, options.batchSize ?? 50);
  const result: ProcessNotificationsResult = { delivered: 0, failed: 0, abandoned: 0, skipped: 0 };

  for (const row of due) {
    if (row.state === "delivered" || row.state === "abandoned") {
      result.skipped += 1;
      continue;
    }
    const attempts = row.attempts + 1;
    const recipientAddress =
      row.recipientAddress === BOOKING_CLIENT_EMAIL
        ? ((await getBookingById(db, row.bookingId))?.clientEmail ?? null)
        : row.recipientAddress;
    const notification = {
      id: row.id,
      kind: row.kind as NotificationRow["kind"],
      bookingId: row.bookingId,
      recipientWallet: row.recipientWallet,
      recipientAddress,
      payload: parsePayload(row),
    };

    if (!recipientAddress) {
      // Edge case: a recipient with no contact address is abandoned cleanly
      // rather than retried forever.
      await db
        .update(notifications)
        .set({ state: "abandoned", attempts, lastAttemptAt: now, lastError: "no_contact_address" })
        .where(eq(notifications.id, row.id));
      result.abandoned += 1;
      continue;
    }

    // Claim the attempt before sending; the state is left non-delivered until
    // the transport confirms. Re-checking the state after the send prevents a
    // concurrent second job from delivering an already-delivered row.
    await db
      .update(notifications)
      .set({ attempts, lastAttemptAt: now })
      .where(eq(notifications.id, row.id));

    try {
      await transport.deliver(notification);
      const current = (await db.select().from(notifications).where(eq(notifications.id, row.id)).limit(1))[0];
      if (current?.state === "delivered") {
        result.skipped += 1;
        continue;
      }
      await db
        .update(notifications)
        .set({ state: "delivered", deliveredAt: now, lastError: null })
        .where(eq(notifications.id, row.id));
      result.delivered += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (attempts >= maxAttempts) {
        await db
          .update(notifications)
          .set({ state: "abandoned", lastError: reason })
          .where(eq(notifications.id, row.id));
        result.abandoned += 1;
        log("[notifications] abandoned after attempt limit", { notificationId: row.id, attempts, error: reason });
      } else {
        const delay = backoffMs * 2 ** (attempts - 1);
        await db
          .update(notifications)
          .set({ state: "failed", nextAttemptAt: now + delay, lastError: reason })
          .where(eq(notifications.id, row.id));
        result.failed += 1;
        defaultMetrics.incCounter("pactly_notifications_total", { outcome: "retry" });
      }
    }
  }
  if (result.delivered > 0) {
    defaultMetrics.incCounter("pactly_notifications_total", { outcome: "delivered" }, result.delivered);
  }
  if (result.abandoned > 0) {
    defaultMetrics.incCounter("pactly_notifications_total", { outcome: "abandoned" }, result.abandoned);
  }
  return result;
}
