/** Issue #359: persistence for a shop's staff members. */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import type { Db } from "./client.js";
import { availabilitySlots, bookings, shopStaff } from "./schema.js";

export type ShopStaffRow = typeof shopStaff.$inferSelect;

export interface NewStaffMember {
  providerProfileId: string;
  displayName: string;
  bio: string;
  walletAddress: string | null;
  bufferMinutes: number | null;
  minimumNoticeMinutes: number | null;
}

export async function insertStaffMember(db: Db, values: NewStaffMember, now: number): Promise<ShopStaffRow> {
  const row = { id: randomUUID(), ...values, isActive: true, createdAt: now, deactivatedAt: null };
  await db.insert(shopStaff).values(row);
  return row;
}

export async function listStaffForProvider(db: Db, providerProfileId: string, activeOnly = false): Promise<ShopStaffRow[]> {
  const conditions = [eq(shopStaff.providerProfileId, providerProfileId)];
  if (activeOnly) conditions.push(eq(shopStaff.isActive, true));
  return db
    .select()
    .from(shopStaff)
    .where(and(...conditions))
    .orderBy(asc(shopStaff.createdAt), sql`rowid`);
}

export async function getStaffById(db: Db, id: string): Promise<ShopStaffRow | undefined> {
  return (await db.select().from(shopStaff).where(eq(shopStaff.id, id)).limit(1))[0];
}

export async function getStaffByWallet(db: Db, walletAddress: string): Promise<ShopStaffRow[]> {
  return db.select().from(shopStaff).where(and(eq(shopStaff.walletAddress, walletAddress), eq(shopStaff.isActive, true)));
}

export async function listAllStaffWallets(db: Db, providerProfileId: string): Promise<string[]> {
  const rows = await db.select({ wallet: shopStaff.walletAddress }).from(shopStaff).where(eq(shopStaff.providerProfileId, providerProfileId));
  return rows.flatMap((row) => (row.wallet ? [row.wallet] : []));
}

export async function listActiveStaffByProviders(db: Db, providerProfileIds: string[]): Promise<Map<string, ShopStaffRow[]>> {
  const result = new Map<string, ShopStaffRow[]>();
  if (providerProfileIds.length === 0) return result;
  const rows = await db
    .select()
    .from(shopStaff)
    .where(and(inArray(shopStaff.providerProfileId, providerProfileIds), eq(shopStaff.isActive, true)))
    .orderBy(asc(shopStaff.createdAt), sql`rowid`);
  for (const row of rows) {
    const list = result.get(row.providerProfileId) ?? [];
    list.push(row);
    result.set(row.providerProfileId, list);
  }
  return result;
}

export interface StaffPatch {
  displayName?: string;
  bio?: string;
  walletAddress?: string | null;
  bufferMinutes?: number | null;
  minimumNoticeMinutes?: number | null;
  isActive?: boolean;
}

export async function updateStaffMember(db: Db, id: string, patch: StaffPatch, now: number): Promise<void> {
  const set: Partial<typeof shopStaff.$inferInsert> = { ...patch };
  if (patch.isActive === false) set.deactivatedAt = now;
  if (patch.isActive === true) set.deactivatedAt = null;
  if (Object.keys(set).length === 0) return;
  await db.update(shopStaff).set(set).where(eq(shopStaff.id, id));
}

/** Locked or held bookings with this member that have not happened yet: what a
 * deactivation leaves in place (it never cancels anything). */
export async function countOpenBookingsForStaff(db: Db, staffId: string, now: number): Promise<number> {
  const rows = await db
    .select({ n: sql<number>`count(*)` })
    .from(bookings)
    .innerJoin(availabilitySlots, sql`${bookings.slotId} = ${availabilitySlots.id}`)
    .where(
      and(
        eq(bookings.staffId, staffId),
        sql`${availabilitySlots.startsAt} > ${now}`,
        sql`(${bookings.escrowState} IS NOT NULL AND ${bookings.escrowState} != 'refunded' AND ${bookings.escrowState} != 'released'
             OR (${bookings.escrowState} IS NULL AND ${bookings.holdExpiresAt} >= ${now}))`,
      ),
    );
  return Number(rows[0]?.n ?? 0);
}
