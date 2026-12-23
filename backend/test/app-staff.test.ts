/**
 * Issue #359: staff members with their own slots and bookings.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Keypair } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { getBookingById, updateEscrowState } from "../src/db/bookings.js";
import { shopStaff } from "../src/db/schema.js";
import {
  ProviderSelfBookingError,
  SlotTakenError,
  SlotUnavailableError,
  holdSlot,
  type HoldSlotResult,
} from "../src/services/booking.js";
import { closeDatabase, openTestDatabase, seedCategory, seedProviderProfile } from "./helpers.js";

const USDC_DEPS = { resolveUsdcAsset: async () => ({ contractId: "CUSDCFAKE" }) as never };
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
/** An hour-aligned start two days out, plus `n` hours. */
const at = (n = 0) => Math.ceil((now() + 2 * 24 * HOUR) / HOUR) * HOUR + n * HOUR;

async function world(shop: { bufferMinutes?: number } = {}) {
  const result = openTestDatabase();
  const app = createApp(result.db);
  const categoryId = await seedCategory(result);
  const shopWallet = Keypair.random().publicKey();
  const providerId = await seedProviderProfile(result, { categoryId, isApproved: true, walletAddress: shopWallet, displayName: "Salon", ...shop });
  const shopToken = await issuePactlyJwt(shopWallet);
  const call = (method: string, path: string, token: string | null, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
    });
  const addStaff = async (name: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await call("POST", "/me/provider/staff", shopToken, { displayName: name, ...extra });
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { staff: { id: string } }).staff.id;
  };
  const hold = (staffId: string | undefined, startsAt: number, wallet = Keypair.random().publicKey()): Promise<HoldSlotResult> =>
    holdSlot(result.db, { providerProfileId: providerId, clientWalletAddress: wallet, slotStartsAt: startsAt, staffId }, { ...USDC_DEPS });
  return { result, app, providerId, shopWallet, shopToken, call, addStaff, hold, categoryId };
}

test("two members can both publish the same start time; each is held separately", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse");
    const b = await w.addStaff("Burak");
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, a);
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, b);
    const first = await w.hold(a, at());
    assert.equal(first.staff?.displayName, "Ayse");
    await assert.rejects(() => w.hold(a, at()), SlotTakenError);
    const second = await w.hold(b, at());
    assert.equal(second.staff?.displayName, "Burak");
    const stored = await getBookingById(w.result.db, second.bookingId);
    assert.equal(stored?.staffId, b, "the hold records the chosen member");
  } finally {
    closeDatabase(w.result);
  }
});

test('"any available" claims a concrete member and never double-books one, even when asked at once', async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse");
    const b = await w.addStaff("Burak");
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, a);
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, b);
    const outcomes = await Promise.allSettled([w.hold("any", at()), w.hold(undefined, at()), w.hold("any", at())]);
    const won = outcomes.filter((o): o is PromiseFulfilledResult<HoldSlotResult> => o.status === "fulfilled").map((o) => o.value);
    assert.equal(won.length, 2);
    assert.notEqual(won[0]!.staff?.id, won[1]!.staff?.id);
    const lost = outcomes.filter((o) => o.status === "rejected") as PromiseRejectedResult[];
    assert.equal(lost.length, 1);
    assert.ok(lost[0]!.reason instanceof SlotTakenError);
  } finally {
    closeDatabase(w.result);
  }
});

test("the shop's own calendar still works and counts as one member of 'any available'", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse");
    await replaceFutureSlots(w.result.db, w.providerId, [at()]);
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, a);
    const one = await w.hold("any", at());
    const two = await w.hold("any", at());
    assert.deepEqual([one.staff?.displayName ?? null, two.staff?.displayName ?? null], [null, "Ayse"], "the shop's own calendar is offered first");
    await assert.rejects(() => w.hold("any", at()), SlotTakenError);
  } finally {
    closeDatabase(w.result);
  }
});

test("a shop without staff behaves exactly as before", async () => {
  const w = await world();
  try {
    await replaceFutureSlots(w.result.db, w.providerId, [at(), at(1)]);
    const held = await w.hold(undefined, at());
    assert.equal(held.staff, null);
    assert.equal((await getBookingById(w.result.db, held.bookingId))?.staffId, null);
    await assert.rejects(() => w.hold(undefined, at()), SlotTakenError);
    const profile = (await (await w.app.request(`/providers/${w.providerId}`)).json()) as { slots: number[]; staff?: unknown };
    assert.deepEqual(profile.slots, [at(1)]);
    assert.equal(profile.staff, undefined, "no staff key on a shop without staff");
  } finally {
    closeDatabase(w.result);
  }
});

test("a buffer applies per person: a locked session blocks only that member's next slot", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse", { bufferMinutes: 60 });
    const b = await w.addStaff("Burak", { bufferMinutes: 60 });
    const t0 = at();
    const t1 = t0 + 50 * 60;
    for (const member of [a, b]) await replaceFutureSlots(w.result.db, w.providerId, [t0, t1], undefined, member);
    const locked = await w.hold(a, t0);
    await updateEscrowState(w.result.db, locked.bookingId, "locked");
    await assert.rejects(() => w.hold(a, t1), SlotUnavailableError);
    const other = await w.hold(b, t1);
    assert.equal(other.staff?.displayName, "Burak");
    const any = await w.hold("any", t1).catch((error) => error);
    assert.ok(any instanceof SlotTakenError, "the only member free of the buffer is already taken");
  } finally {
    closeDatabase(w.result);
  }
});

test("a member's own minimum notice replaces the shop's", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse", { minimumNoticeMinutes: 60 * 24 * 10 });
    const b = await w.addStaff("Burak");
    for (const member of [a, b]) await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, member);
    await assert.rejects(() => w.hold(a, at()), SlotUnavailableError);
    assert.equal((await w.hold(b, at())).staff?.displayName, "Burak");
  } finally {
    closeDatabase(w.result);
  }
});

test("deactivating a member keeps their bookings, blocks new holds, and says how many remain", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse");
    await replaceFutureSlots(w.result.db, w.providerId, [at(), at(2)], undefined, a);
    const kept = await w.hold(a, at());
    await updateEscrowState(w.result.db, kept.bookingId, "locked");
    const res = await w.call("PATCH", `/me/provider/staff/${a}`, w.shopToken, { isActive: false });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { staff: { isActive: boolean }; futureBookingsKept: number };
    assert.equal(body.staff.isActive, false);
    assert.equal(body.futureBookingsKept, 1);
    assert.ok(await getBookingById(w.result.db, kept.bookingId), "the booking is untouched");
    await assert.rejects(() => w.hold(a, at(2)), SlotUnavailableError);
    await assert.rejects(() => w.hold("any", at(2)), SlotUnavailableError);
    const profile = (await (await w.app.request(`/providers/${w.providerId}`)).json()) as { staff?: unknown[]; slots: number[] };
    assert.equal(profile.staff, undefined);
    assert.deepEqual(profile.slots, []);
    await w.call("PATCH", `/me/provider/staff/${a}`, w.shopToken, { isActive: true });
    assert.equal((await w.hold(a, at(2))).staff?.displayName, "Ayse");
  } finally {
    closeDatabase(w.result);
  }
});

test("a member's wallet cannot book their own shop", async () => {
  const w = await world();
  try {
    const wallet = Keypair.random().publicKey();
    const a = await w.addStaff("Ayse", { walletAddress: wallet });
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, a);
    await replaceFutureSlots(w.result.db, w.providerId, [at()]);
    await assert.rejects(() => w.hold("any", at(), wallet), ProviderSelfBookingError);
  } finally {
    closeDatabase(w.result);
  }
});

test("a staff wallet reads only its own member's bookings, read-only and without client details", async () => {
  const w = await world();
  try {
    const wallet = Keypair.random().publicKey();
    const a = await w.addStaff("Ayse", { walletAddress: wallet });
    const b = await w.addStaff("Burak");
    for (const member of [a, b]) await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, member);
    const mine = await w.hold(a, at());
    await w.hold(b, at());
    const token = await issuePactlyJwt(wallet);
    const res = await w.call("GET", "/me/staff/bookings", token);
    const list = ((await res.json()) as { bookings: Array<Record<string, unknown>> }).bookings;
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, mine.bookingId);
    assert.equal(list[0]!.staffName, "Ayse");
    assert.ok(!("clientWalletAddress" in list[0]!) && !("clientEmail" in list[0]!));
    const stranger = await issuePactlyJwt(Keypair.random().publicKey());
    assert.deepEqual(((await (await w.call("GET", "/me/staff/bookings", stranger)).json()) as { bookings: unknown[] }).bookings, []);
    assert.equal((await w.call("GET", "/me/staff/bookings", null)).status, 401);
    for (const [method, path] of [["PATCH", `/me/provider/staff/${a}`], ["POST", "/me/provider/staff"], ["GET", "/me/provider/bookings"]] as const) {
      assert.equal((await w.call(method, path, token, { displayName: "x" })).status, 404, `${method} ${path} is the owner's, not a member's`);
    }
  } finally {
    closeDatabase(w.result);
  }
});

test("the shop panel can filter bookings by member, and the export has a staff column", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse");
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, a);
    await replaceFutureSlots(w.result.db, w.providerId, [at(1)]);
    await w.hold(a, at());
    await w.hold(undefined, at(1));
    const listFor = async (query: string) =>
      ((await (await w.call("GET", `/me/provider/bookings${query}`, w.shopToken)).json()) as { bookings: Array<{ staffName: string | null }> }).bookings;
    assert.equal((await listFor("")).length, 2);
    assert.deepEqual((await listFor(`?staffId=${a}`)).map((b) => b.staffName), ["Ayse"]);
    assert.deepEqual((await listFor("?staffId=none")).map((b) => b.staffName), [null]);
    const csv = await (await w.call("GET", `/me/provider/bookings/export?from=0&to=${at(10)}`, w.shopToken)).text();
    const lines = csv.trim().split("\r\n");
    assert.ok(lines[0]!.endsWith(",staff"));
    assert.ok(lines.some((line) => line.endsWith(",Ayse")));
  } finally {
    closeDatabase(w.result);
  }
});

test("the public profile and the card list active members, with their own offered times", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse", { bio: "Colour specialist" });
    const b = await w.addStaff("Burak");
    await replaceFutureSlots(w.result.db, w.providerId, [at(), at(1)], undefined, a);
    await replaceFutureSlots(w.result.db, w.providerId, [at()], undefined, b);
    const profile = (await (await w.app.request(`/providers/${w.providerId}`)).json()) as {
      slots: number[];
      staff: Array<{ id: string; displayName: string; bio: string; slots: number[]; walletAddress?: string }>;
    };
    assert.deepEqual(profile.slots, [at(), at(1)], "two members free at once are one offered start");
    assert.deepEqual(profile.staff.map((s) => [s.displayName, s.slots.length]), [["Ayse", 2], ["Burak", 1]]);
    assert.equal(profile.staff[0]!.bio, "Colour specialist");
    assert.ok(profile.staff.every((s) => s.walletAddress === undefined), "no wallets in the public view");
    const cards = (await (await w.app.request("/providers")).json()) as { providers: Array<{ id: string; staff?: Array<{ displayName: string }>; earliestSlots: number[] }> };
    const card = cards.providers.find((p) => p.id === w.providerId)!;
    assert.deepEqual(card.staff?.map((s) => s.displayName), ["Ayse", "Burak"]);
    assert.deepEqual(card.earliestSlots, [at(), at(1)]);
  } finally {
    closeDatabase(w.result);
  }
});

test("a member's slots are set through the shop panel, validated, and leave other calendars alone", async () => {
  const w = await world();
  try {
    const a = await w.addStaff("Ayse");
    const b = await w.addStaff("Burak");
    await replaceFutureSlots(w.result.db, w.providerId, [at(5)], undefined, b);
    await replaceFutureSlots(w.result.db, w.providerId, [at(6)]);
    const ok = await w.call("PUT", `/me/provider/staff/${a}/availability`, w.shopToken, { slots: [at(), at(2)] });
    assert.equal(ok.status, 200, await ok.clone().text());
    const list = ((await (await w.call("GET", "/me/provider/staff", w.shopToken)).json()) as { staff: Array<{ displayName: string; slots: number[] }> }).staff;
    assert.deepEqual(list.map((m) => [m.displayName, m.slots]), [["Ayse", [at(), at(2)]], ["Burak", [at(5)]]]);
    const own = (await (await w.call("GET", "/me/provider", w.shopToken)).json()) as { slots: number[] };
    assert.deepEqual(own.slots, [at(6)], "the shop's own calendar is untouched");
    const bad = await w.call("PUT", `/me/provider/staff/${a}/availability`, w.shopToken, { slots: [at() + 1] });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { code: string }).code, "INVALID_SLOTS");
  } finally {
    closeDatabase(w.result);
  }
});

test("staff details are validated, scoped to the owner's shop, and capped", async () => {
  const w = await world();
  try {
    for (const bad of [{}, { displayName: "" }, { displayName: "x".repeat(81) }, { displayName: "A", walletAddress: "nope" }, { displayName: "A", bufferMinutes: -1 }, { displayName: "A", bio: "b".repeat(301) }, { displayName: "A", walletAddress: w.shopWallet }]) {
      const res = await w.call("POST", "/me/provider/staff", w.shopToken, bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(((await res.json()) as { code: string }).code, "INVALID_STAFF");
    }
    const a = await w.addStaff("Ayse");
    const other = await world();
    try {
      assert.equal((await other.call("PATCH", `/me/provider/staff/${a}`, other.shopToken, { displayName: "Hijack" })).status, 404);
      assert.equal((await other.call("PUT", `/me/provider/staff/${a}/availability`, other.shopToken, { slots: [] })).status, 404);
    } finally {
      closeDatabase(other.result);
    }
    const row = (await w.result.db.select().from(shopStaff).where(eq(shopStaff.id, a)))[0]!;
    assert.equal(row.displayName, "Ayse");
    assert.equal((await w.call("POST", "/me/provider/staff", null, { displayName: "x" })).status, 401);
    for (let i = 1; i < 25; i += 1) await w.addStaff(`Member ${i}`);
    assert.equal((await w.call("POST", "/me/provider/staff", w.shopToken, { displayName: "Too many" })).status, 409);
  } finally {
    closeDatabase(w.result);
  }
});
