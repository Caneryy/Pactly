/** Issue #277: durable stream event rows backing SSE reconnect replay. */
import { and, asc, eq, gt, inArray } from "drizzle-orm";

import type { Db, DbOrTx } from "./client.js";
import { bookings, providerProfiles, streamEvents } from "./schema.js";

export interface StreamEventPayload {
  bookingId: string;
  type: string;
  /** Identifiers and the new state only -- never amounts or personal data. */
  [key: string]: unknown;
}

export type StreamEventRow = typeof streamEvents.$inferSelect;

/** Synchronous insert so write paths can append inside a transaction. */
export function insertStreamEventSync(
  db: DbOrTx,
  bookingId: string,
  type: string,
  state: Record<string, unknown>,
  createdAt = Date.now(),
): number {
  const payload = JSON.stringify({ bookingId, type, ...state });
  const result = db
    .insert(streamEvents)
    .values({ bookingId, eventType: type, state: payload, createdAt })
    .run();
  return Number(result.lastInsertRowid);
}

/** Lists events after `afterId` for the given booking ids, oldest first. */
export async function listStreamEventsAfter(
  db: Db,
  bookingIds: string[],
  afterId: number,
  limit = 200,
): Promise<StreamEventRow[]> {
  if (bookingIds.length === 0) return [];
  const rows = await db
    .select()
    .from(streamEvents)
    .where(and(inArray(streamEvents.bookingId, bookingIds), gt(streamEvents.id, afterId)))
    .orderBy(asc(streamEvents.id));
  return rows.slice(0, limit);
}

/** Booking ids where `walletAddress` is either the client or the shop. */
export async function listStreamBookingIdsForWallet(db: Db, walletAddress: string): Promise<string[]> {
  const clientRows = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(eq(bookings.clientWalletAddress, walletAddress));
  const providerRows = await db
    .select({ id: bookings.id })
    .from(bookings)
    .innerJoin(providerProfiles, eq(bookings.providerProfileId, providerProfiles.id))
    .where(eq(providerProfiles.walletAddress, walletAddress));
  return [...new Set([...clientRows, ...providerRows].map((row) => row.id))];
}

/** Whether `walletAddress` is a party to this booking. */
export async function walletIsBookingParty(db: Db, bookingId: string, walletAddress: string): Promise<boolean> {
  const rows = await db
    .select({ clientWalletAddress: bookings.clientWalletAddress, providerWallet: providerProfiles.walletAddress })
    .from(bookings)
    .innerJoin(providerProfiles, eq(bookings.providerProfileId, providerProfiles.id))
    .where(eq(bookings.id, bookingId))
    .limit(1);
  const row = rows[0];
  if (!row) return false;
  return row.clientWalletAddress === walletAddress || row.providerWallet === walletAddress;
}

/** Latest event id, used to initialise a fresh subscription. */
export async function maxStreamEventId(db: Db): Promise<number> {
  const rows = await db.select({ id: streamEvents.id }).from(streamEvents).orderBy(asc(streamEvents.id));
  const last = rows[rows.length - 1];
  return last?.id ?? 0;
}
