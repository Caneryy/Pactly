/**
 * Issue #359: a shop's staff members, each with their own calendar.
 *
 * Money is unchanged: deposits and balances go to the shop's wallet, and a
 * member's wallet (optional) only lets them read their own bookings. A shop
 * with no members behaves exactly as before: its slots and bookings sit on the
 * default calendar (null staff id).
 */
import { StrKey } from "@stellar/stellar-sdk";
import { and, asc, eq } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { listFutureSlots, replaceFutureSlots } from "../db/availabilitySlots.js";
import { availabilitySlots, bookings } from "../db/schema.js";
import { listProviderBreaks } from "../db/providerBreaks.js";
import { getProviderProfileById, getProviderProfileByWallet } from "../db/providerProfiles.js";
import {
  countOpenBookingsForStaff,
  getStaffById,
  getStaffByWallet,
  insertStaffMember,
  listStaffForProvider,
  updateStaffMember,
  type ShopStaffRow,
  type StaffPatch,
} from "../db/shopStaff.js";
import { filterSlotsOutsideBreaks } from "./availability.js";
import { InvalidAvailabilitySlotsError, NotAProviderError, validateAvailabilitySlots } from "./profile.js";

export const MAX_STAFF_PER_SHOP = 25;
export const MAX_STAFF_NAME_LENGTH = 80;
export const MAX_STAFF_BIO_LENGTH = 300;

export class InvalidStaffError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, string>,
  ) {
    super(message);
    this.name = "InvalidStaffError";
  }
}
export class StaffNotFoundError extends Error {
  constructor() {
    super("That staff member could not be found.");
    this.name = "StaffNotFoundError";
  }
}
export class TooManyStaffError extends Error {
  constructor() {
    super(`A shop can have at most ${MAX_STAFF_PER_SHOP} staff members.`);
    this.name = "TooManyStaffError";
  }
}

export interface StaffView {
  id: string;
  displayName: string;
  bio: string;
  isActive: boolean;
  walletAddress: string | null;
  bufferMinutes: number | null;
  minimumNoticeMinutes: number | null;
}

export function toStaffView(row: ShopStaffRow): StaffView {
  return {
    id: row.id,
    displayName: row.displayName,
    bio: row.bio,
    isActive: row.isActive,
    walletAddress: row.walletAddress,
    bufferMinutes: row.bufferMinutes,
    minimumNoticeMinutes: row.minimumNoticeMinutes,
  };
}

/** The public face of a member: no wallet, no settings. */
export interface PublicStaffView {
  id: string;
  displayName: string;
  bio: string;
}

export function toPublicStaffView(row: ShopStaffRow): PublicStaffView {
  return { id: row.id, displayName: row.displayName, bio: row.bio };
}

function optionalMinutes(value: unknown, field: string, max: number, errors: Record<string, string>): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    errors[field] = `Enter a whole number of minutes from 0 to ${max}, or leave it empty to use the shop's setting.`;
    return undefined;
  }
  return value;
}

function parseStaffPatch(input: unknown, requireName: boolean, ownerWallet: string): StaffPatch {
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  const patch: StaffPatch = {};
  if (body.displayName !== undefined || requireName) {
    const name = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (name === "" || name.length > MAX_STAFF_NAME_LENGTH) {
      errors.displayName = `Enter a name of 1 to ${MAX_STAFF_NAME_LENGTH} characters.`;
    } else {
      patch.displayName = name;
    }
  }
  if (body.bio !== undefined) {
    const bio = typeof body.bio === "string" ? body.bio.trim() : "";
    if (typeof body.bio !== "string" || bio.length > MAX_STAFF_BIO_LENGTH) {
      errors.bio = `A short bio can be at most ${MAX_STAFF_BIO_LENGTH} characters.`;
    } else {
      patch.bio = bio;
    }
  }
  if (body.walletAddress !== undefined) {
    if (body.walletAddress === null || body.walletAddress === "") {
      patch.walletAddress = null;
    } else if (typeof body.walletAddress !== "string" || !StrKey.isValidEd25519PublicKey(body.walletAddress.trim())) {
      errors.walletAddress = "Enter a valid Stellar address (starts with G) or leave it empty.";
    } else if (body.walletAddress.trim() === ownerWallet) {
      errors.walletAddress = "That is the shop's own wallet. Leave it empty for the owner.";
    } else {
      patch.walletAddress = body.walletAddress.trim();
    }
  }
  const buffer = optionalMinutes(body.bufferMinutes, "bufferMinutes", 240, errors);
  if (buffer !== undefined) patch.bufferMinutes = buffer;
  const notice = optionalMinutes(body.minimumNoticeMinutes, "minimumNoticeMinutes", 60 * 24 * 14, errors);
  if (notice !== undefined) patch.minimumNoticeMinutes = notice;
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean") errors.isActive = "isActive must be true or false.";
    else patch.isActive = body.isActive;
  }
  if (Object.keys(errors).length > 0) throw new InvalidStaffError("Some staff details need fixing.", errors);
  return patch;
}

async function ownProfile(db: Db, walletAddress: string) {
  const profile = await getProviderProfileByWallet(db, walletAddress);
  if (!profile) throw new NotAProviderError();
  return profile;
}

async function ownMember(db: Db, walletAddress: string, staffId: string) {
  const profile = await ownProfile(db, walletAddress);
  const member = await getStaffById(db, staffId);
  if (!member || member.providerProfileId !== profile.id) throw new StaffNotFoundError();
  return { profile, member };
}

export interface StaffListItem extends StaffView {
  /** This member's own future slots (UTC epoch seconds), for the panel. */
  slots: number[];
}

export async function listOwnStaff(db: Db, walletAddress: string, now: number = Math.floor(Date.now() / 1000)): Promise<StaffListItem[]> {
  const profile = await ownProfile(db, walletAddress);
  const members = await listStaffForProvider(db, profile.id);
  const result: StaffListItem[] = [];
  for (const member of members) {
    const rows = await listFutureSlots(db, profile.id, { now, staffId: member.id });
    result.push({ ...toStaffView(member), slots: rows.map((row) => row.startsAt) });
  }
  return result;
}

export async function createStaff(
  db: Db,
  walletAddress: string,
  input: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<StaffView> {
  const profile = await ownProfile(db, walletAddress);
  const patch = parseStaffPatch(input, true, walletAddress);
  if ((await listStaffForProvider(db, profile.id)).length >= MAX_STAFF_PER_SHOP) throw new TooManyStaffError();
  const row = await insertStaffMember(
    db,
    {
      providerProfileId: profile.id,
      displayName: patch.displayName!,
      bio: patch.bio ?? "",
      walletAddress: patch.walletAddress ?? null,
      bufferMinutes: patch.bufferMinutes ?? null,
      minimumNoticeMinutes: patch.minimumNoticeMinutes ?? null,
    },
    now,
  );
  return toStaffView(row);
}

export interface UpdateStaffResult {
  staff: StaffView;
  /** Deactivation keeps these bookings and blocks only new holds; the panel
   * tells the shop how many future bookings remain with the member. */
  futureBookingsKept: number;
}

export async function updateStaff(
  db: Db,
  walletAddress: string,
  staffId: string,
  input: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<UpdateStaffResult> {
  const { member } = await ownMember(db, walletAddress, staffId);
  const patch = parseStaffPatch(input, false, walletAddress);
  await updateStaffMember(db, member.id, patch, now);
  const updated = (await getStaffById(db, member.id))!;
  return {
    staff: toStaffView(updated),
    futureBookingsKept: patch.isActive === false ? await countOpenBookingsForStaff(db, member.id, now) : 0,
  };
}

/** `PUT /me/provider/staff/:id/availability`: replaces this member's future
 * slots. The shop's own calendar and every other member's are untouched. */
export async function setStaffAvailability(
  db: Db,
  walletAddress: string,
  staffId: string,
  slots: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<StaffListItem> {
  const { profile, member } = await ownMember(db, walletAddress, staffId);
  if (!Array.isArray(slots) || slots.some((slot) => typeof slot !== "number")) {
    throw new InvalidAvailabilitySlotsError({ slots: "slots must be an array of epoch seconds." });
  }
  const details = validateAvailabilitySlots(slots as number[], profile.sessionLengthMinutes, now);
  if (Object.keys(details).length > 0) throw new InvalidAvailabilitySlotsError(details);
  const breaks = await listProviderBreaks(db, profile.id);
  await replaceFutureSlots(db, profile.id, filterSlotsOutsideBreaks(slots as number[], profile.timezone, breaks), now, member.id);
  const rows = await listFutureSlots(db, profile.id, { now, staffId: member.id });
  return { ...toStaffView(member), slots: rows.map((row) => row.startsAt) };
}

export interface StaffBookingItem {
  id: string;
  shopName: string;
  staffName: string;
  slotStartsAt: number | null;
  escrowState: string | null;
  balanceState: string;
}

/** `GET /me/staff/bookings`: read-only, a staff wallet sees only the bookings
 * on its own member calendar(s) and nothing about the client. */
export async function listBookingsForStaffWallet(db: Db, walletAddress: string): Promise<StaffBookingItem[]> {
  const members = await getStaffByWallet(db, walletAddress);
  const items: StaffBookingItem[] = [];
  for (const member of members) {
    const profile = await ownProfileById(db, member.providerProfileId);
    const rows = await db
      .select({ id: bookings.id, escrowState: bookings.escrowState, balanceState: bookings.balanceState, startsAt: availabilitySlots.startsAt })
      .from(bookings)
      .leftJoin(availabilitySlots, eq(bookings.slotId, availabilitySlots.id))
      .where(and(eq(bookings.staffId, member.id)))
      .orderBy(asc(availabilitySlots.startsAt));
    for (const row of rows) {
      items.push({
        id: row.id,
        shopName: profile?.displayName ?? "",
        staffName: member.displayName,
        slotStartsAt: row.startsAt ?? null,
        escrowState: row.escrowState ?? null,
        balanceState: row.balanceState,
      });
    }
  }
  return items;
}

async function ownProfileById(db: Db, providerProfileId: string) {
  return getProviderProfileById(db, providerProfileId);
}
