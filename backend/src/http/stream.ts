/**
 * Issue #277: server-sent events for booking state changes.
 *
 * The publisher is an in-process bus fed from the write paths (see
 * {@link publishStreamEvent}); every subscription also polls the
 * `stream_events` table, which is the fallback that delivers a second
 * instance's writes. Each stored event has a monotonically increasing id, so
 * a reconnect with `Last-Event-ID` (or `?lastEventId=`) replays what was
 * missed from stored rows.
 */
import { randomUUID } from "node:crypto";

import type { Context } from "hono";
import { streamSSE } from "hono/streaming";

import type { Db, DbOrTx } from "../db/client.js";
import {
  insertStreamEventSync,
  listStreamBookingIdsForWallet,
  listStreamEventsAfter,
  maxStreamEventId,
  walletIsBookingParty,
  type StreamEventPayload,
} from "../db/streamEvents.js";
import { logger } from "../observability/logger.js";
import { defaultMetrics } from "../observability/metrics.js";

type Listener = () => void;

const listenersByBooking = new Map<string, Set<Listener>>();
const activeConnectionsByWallet = new Map<string, number>();

function addListener(bookingId: string, listener: Listener): () => void {
  let set = listenersByBooking.get(bookingId);
  if (!set) {
    set = new Set();
    listenersByBooking.set(bookingId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) listenersByBooking.delete(bookingId);
  };
}

/** Wakes every subscriber watching this booking so an in-process write is
 * delivered without waiting for the polling tick. */
export function notifyStreamSubscribers(bookingId: string): void {
  for (const listener of listenersByBooking.get(bookingId) ?? []) {
    try {
      listener();
    } catch {
      // A subscriber's wake callback must never fail the writer.
    }
  }
}

/** Records a stream event and notifies the in-process bus. The event carries
 * identifiers and the new state only, never amounts or personal data. */
export function publishStreamEventSync(
  db: DbOrTx,
  bookingId: string,
  type: string,
  state: Record<string, unknown>,
  createdAt = Date.now(),
): number {
  const id = insertStreamEventSync(db, bookingId, type, state, createdAt);
  notifyStreamSubscribers(bookingId);
  defaultMetrics.incCounter("pactly_stream_events_total", { type });
  return id;
}

export interface StreamSubscriptionOptions {
  db: Db;
  walletAddress: string;
  /** Restrict to one booking; omitted for `/me/stream` (all bookings the
   * caller is a party to). */
  bookingId?: string;
  lastEventId?: number;
  /** UTC epoch milliseconds when the session token expires. */
  tokenExpiresAt?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxQueueEvents?: number;
  maxConnectionsPerWallet?: number;
  now?: () => number;
}

export interface StreamConnectionHandle {
  /** Resolves when the stream closes. */
  run: (c: Context) => Promise<Response>;
}

function parseLastEventId(c: Context): number {
  const raw = c.req.header("Last-Event-ID") ?? c.req.query("lastEventId") ?? "0";
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

/** Reads a Pactly JWT from the Authorization header or, because the
 * browser's EventSource cannot send a header, from the `token` query. */
export function extractStreamToken(c: Context): string | undefined {
  const header = c.req.header("Authorization");
  if (header && /^bearer\s+/i.test(header)) return header.replace(/^bearer\s+/i, "");
  const query = c.req.query("token");
  return query && query.length > 0 ? query : undefined;
}

/** Decodes a JWT's `exp` claim (epoch ms) without verifying -- verification
 * has already happened. */
export function jwtExpiryMs(token: string): number | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    if (typeof decoded.exp !== "number") return undefined;
    return decoded.exp * 1000;
  } catch {
    return undefined;
  }
}

export function getActiveConnectionCount(walletAddress: string): number {
  return activeConnectionsByWallet.get(walletAddress) ?? 0;
}

/** Builds a Hono response for one SSE subscription. */
export function createStreamResponse(c: Context, options: StreamSubscriptionOptions): Response {
  const {
    db,
    walletAddress,
    bookingId,
    pollIntervalMs = 500,
    heartbeatIntervalMs = 15_000,
    maxQueueEvents = 200,
    maxConnectionsPerWallet = 5,
    now = () => Date.now(),
  } = options;
  const lastEventId = parseLastEventId(c);

  const current = getActiveConnectionCount(walletAddress);
  if (current >= maxConnectionsPerWallet) {
    return c.json(
      { code: "TOO_MANY_STREAMS", message: "Too many open streams for this wallet. Close one and try again." },
      429,
    );
  }
  activeConnectionsByWallet.set(walletAddress, current + 1);

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const count = activeConnectionsByWallet.get(walletAddress) ?? 1;
    if (count <= 1) activeConnectionsByWallet.delete(walletAddress);
    else activeConnectionsByWallet.set(walletAddress, count - 1);
  };

  return streamSSE(c, async (stream) => {
    let aborted = false;
    let cursor = lastEventId;
    let lastHeartbeatAt = now();
    let allowedBookingIds = new Set<string>();
    let unsubscribers: Array<() => void> = [];
    let woken = false;
    let wakeResolver: (() => void) | undefined;

    const wake = (): void => {
      woken = true;
      wakeResolver?.();
      wakeResolver = undefined;
    };

    const cleanup = (): void => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      unsubscribers = [];
      release();
    };

    stream.onAbort(() => {
      aborted = true;
      wake();
      cleanup();
    });

    try {
      if (bookingId) {
        if (!(await walletIsBookingParty(db, bookingId, walletAddress))) {
          await stream.writeSSE({ event: "error", data: JSON.stringify({ code: "BOOKING_NOT_FOUND" }) });
          return;
        }
        allowedBookingIds = new Set([bookingId]);
        unsubscribers.push(addListener(bookingId, wake));
      } else {
        // Fresh sessions only receive events from now on; a reconnect with an
        // id replays from that id. A fresh connection with no id starts at
        // the current max so it does not replay the whole history.
        const ids = await listStreamBookingIdsForWallet(db, walletAddress);
        allowedBookingIds = new Set(ids);
        if (cursor === 0) {
          cursor = await maxStreamEventId(db);
        }
        for (const id of ids) unsubscribers.push(addListener(id, wake));
      }

      const refreshAccess = async (): Promise<void> => {
        if (bookingId) {
          const stillParty = await walletIsBookingParty(db, bookingId, walletAddress);
          if (!stillParty) {
            await stream.writeSSE({ event: "close", data: JSON.stringify({ reason: "access_lost" }) });
            aborted = true;
            return;
          }
        } else {
          const ids = await listStreamBookingIdsForWallet(db, walletAddress);
          const next = new Set(ids);
          for (const id of ids) {
            if (!allowedBookingIds.has(id)) {
              allowedBookingIds.add(id);
              unsubscribers.push(addListener(id, wake));
            }
          }
          for (const id of [...allowedBookingIds]) {
            if (!next.has(id)) allowedBookingIds.delete(id);
          }
        }
      };

      while (!aborted) {
        if (options.tokenExpiresAt !== undefined && now() >= options.tokenExpiresAt) {
          await stream.writeSSE({ event: "close", data: JSON.stringify({ reason: "token_expired" }) });
          break;
        }

        await refreshAccess();
        if (aborted) break;

        const rows = await listStreamEventsAfter(db, [...allowedBookingIds], cursor, maxQueueEvents + 1);
        if (rows.length > maxQueueEvents) {
          // Slow consumer: close so the client reconnects and replays from
          // its last received id rather than buffering without bound.
          await stream.writeSSE({ event: "close", data: JSON.stringify({ reason: "slow_consumer" }) });
          break;
        }
        for (const row of rows) {
          let payload: StreamEventPayload;
          try {
            payload = JSON.parse(row.state) as StreamEventPayload;
          } catch {
            payload = { bookingId: row.bookingId, type: row.eventType };
          }
          await stream.writeSSE({ id: String(row.id), data: JSON.stringify(payload) });
          cursor = Math.max(cursor, row.id);
        }

        if (rows.length > 0) {
          lastHeartbeatAt = now();
        } else if (now() - lastHeartbeatAt >= heartbeatIntervalMs) {
          await stream.writeSSE({ event: "heartbeat", data: "{}" });
          lastHeartbeatAt = now();
        }

        if (aborted) break;
        woken = false;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wakeResolver = undefined;
            resolve();
          }, Math.min(pollIntervalMs, Math.max(1, heartbeatIntervalMs)));
          wakeResolver = () => {
            clearTimeout(timer);
            resolve();
          };
          if (woken) wakeResolver();
        });
      }
    } catch (error) {
      logger.error("stream subscription failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      cleanup();
    }
  });
}

export function newStreamId(): string {
  return randomUUID();
}
