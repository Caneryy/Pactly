/** Issue #278: notification transports -- signed webhook and dev log. */
import { createHmac, timingSafeEqual } from "node:crypto";

import { logger } from "../observability/logger.js";
import type { DeliveryNotification, NotificationTransport } from "./types.js";

export interface WebhookTransportOptions {
  url: string;
  secret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Posts a signed JSON payload to a webhook. Redirects are never followed
 * (`redirect: "manual"`), and a slow endpoint times out. */
export function createWebhookTransport(options: WebhookTransportOptions): NotificationTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  return {
    name: "webhook",
    async deliver(notification: DeliveryNotification): Promise<void> {
      if (!options.url) throw new Error("Notification webhook URL is not configured");
      // An empty key would sign every payload with a value anyone can compute.
      if (!options.secret) throw new Error("Notification webhook secret is not configured");
      const body = JSON.stringify({
        id: notification.id,
        kind: notification.kind,
        bookingId: notification.bookingId,
        recipient: notification.recipientAddress ?? notification.recipientWallet,
        payload: notification.payload,
      });
      const signature = createHmac("sha256", options.secret).update(body).digest("hex");
      const response = await fetchImpl(options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pactly-signature": `sha256=${signature}`,
          "x-pactly-event": notification.kind,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`Webhook answered with redirect ${response.status}`);
      }
      if (!response.ok) {
        throw new Error(`Webhook answered with status ${response.status}`);
      }
    },
  };
}

/** Development transport: writes each message to the structured log. */
export function createLogTransport(log: (message: string, fields?: Record<string, unknown>) => void = logger.info): NotificationTransport {
  return {
    name: "log",
    async deliver(notification: DeliveryNotification): Promise<void> {
      log(`[notifications] ${notification.kind} for booking ${notification.bookingId}`, {
        notificationId: notification.id,
        kind: notification.kind,
        bookingId: notification.bookingId,
        recipient: notification.recipientWallet,
      });
    },
  };
}

export function verifyWebhookSignature(secret: string, body: string, header: string | undefined): boolean {
  if (!header || !secret) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}
