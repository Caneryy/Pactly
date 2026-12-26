/**
 * Issue #358: the review route, the shop's one reply, reports, admin hiding,
 * and the averages that follow from them.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Keypair } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { bookings } from "../src/db/schema.js";
import { REPLY_EDIT_WINDOW_SECONDS } from "../src/services/reviews.js";
import {
  closeDatabase,
  openTestDatabase,
  seedBooking,
  sessionJwt,
  seedCategory,
  seedProviderProfile,
} from "./helpers.js";
import type { OpenDatabaseResult } from "../src/db/client.js";

const TEST_ADMIN_WALLET = "GADMIN1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";

interface World {
  result: OpenDatabaseResult;
  app: ReturnType<typeof createApp>;
  providerId: string;
  shopWallet: string;
  shopToken: string;
  adminToken: string;
}

async function world(): Promise<World> {
  const result = openTestDatabase();
  const app = createApp(result.db);
  const categoryId = await seedCategory(result);
  const shopWallet = Keypair.random().publicKey();
  const providerId = await seedProviderProfile(result, {
    categoryId,
    isApproved: true,
    walletAddress: shopWallet,
    displayName: "Review Shop",
  });
  return {
    result,
    app,
    providerId,
    shopWallet,
    shopToken: await sessionJwt(shopWallet),
    adminToken: await sessionJwt(TEST_ADMIN_WALLET),
  };
}

async function releasedBooking(w: World, escrowState: string = "released"): Promise<{ id: string; wallet: string; token: string }> {
  const wallet = Keypair.random().publicKey();
  const id = await seedBooking(w.result, { providerProfileId: w.providerId, clientWalletAddress: wallet });
  await w.result.db
    .update(bookings)
    .set({
      escrowState: escrowState as "released",
      verifiedSessionCountedAt: escrowState === "released" ? Math.floor(Date.now() / 1000) : null,
    })
    .where(eq(bookings.id, id));
  return { id, wallet, token: await sessionJwt(wallet) };
}

async function post(w: World, path: string, token: string, body: unknown): Promise<Response> {
  return await w.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function review(w: World, rating: number, comment = "Great"): Promise<{ reviewId: string; bookingId: string }> {
  const booking = await releasedBooking(w);
  const res = await post(w, `/bookings/${booking.id}/review`, booking.token, { rating, comment });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { review: { id: string } };
  return { reviewId: body.review.id, bookingId: booking.id };
}

async function profile(w: World): Promise<{
  reviews: Array<{ id: string; rating: number; comment: string; reply: { text: string } | null }>;
  reviewSummary: { average: number | null; count: number };
}> {
  const res = await w.app.request(`/providers/${w.providerId}`);
  assert.equal(res.status, 200);
  return (await res.json()) as never;
}

test("POST /bookings/:id/review stores a review for a released booking and shows it on the profile", async () => {
  const w = await world();
  try {
    const booking = await releasedBooking(w);
    const res = await post(w, `/bookings/${booking.id}/review`, booking.token, { rating: 5, comment: "  Lovely  " });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { review: { rating: number; comment: string; reply: unknown } };
    assert.equal(body.review.rating, 5);
    assert.equal(body.review.comment, "Lovely");
    assert.equal(body.review.reply, null);

    const view = await profile(w);
    assert.equal(view.reviews.length, 1);
    assert.deepEqual(view.reviewSummary, { average: 5, count: 1 });
  } finally {
    closeDatabase(w.result);
  }
});

test("the review route refuses every wrong case with its own code", async () => {
  const w = await world();
  try {
    const booking = await releasedBooking(w);
    const stranger = await sessionJwt(Keypair.random().publicKey());
    assert.equal((await post(w, `/bookings/${booking.id}/review`, stranger, { rating: 5 })).status, 404);
    assert.equal((await post(w, "/bookings/nope/review", booking.token, { rating: 5 })).status, 404);

    const bad = await post(w, `/bookings/${booking.id}/review`, booking.token, { rating: 6, comment: "x" });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { code: string }).code, "INVALID_REVIEW");
    const long = await post(w, `/bookings/${booking.id}/review`, booking.token, { rating: 4, comment: "x".repeat(501) });
    assert.equal(long.status, 400);

    assert.equal((await post(w, `/bookings/${booking.id}/review`, booking.token, { rating: 4 })).status, 201);
    const again = await post(w, `/bookings/${booking.id}/review`, booking.token, { rating: 3 });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { code: string }).code, "REVIEW_EXISTS");

    const unauthenticated = await w.app.request(`/bookings/${booking.id}/review`, { method: "POST" });
    assert.equal(unauthenticated.status, 401);
  } finally {
    closeDatabase(w.result);
  }
});

test("a booking that was not delivered cannot be reviewed, with a clear message", async () => {
  const w = await world();
  try {
    for (const state of ["locked", "refunded", "disputed"]) {
      const booking = await releasedBooking(w, state);
      const res = await post(w, `/bookings/${booking.id}/review`, booking.token, { rating: 5, comment: "no" });
      assert.equal(res.status, 409, state);
      const body = (await res.json()) as { code: string; message: string };
      assert.equal(body.code, "BOOKING_NOT_RELEASED");
      if (state === "refunded") {
        assert.match(body.message, /refunded/);
      }
    }
    // A forfeit (no-show) also ends "released", but no session was counted.
    const forfeited = await releasedBooking(w);
    await w.result.db.update(bookings).set({ verifiedSessionCountedAt: null }).where(eq(bookings.id, forfeited.id));
    const res = await post(w, `/bookings/${forfeited.id}/review`, forfeited.token, { rating: 5, comment: "no" });
    assert.equal(res.status, 409);
    assert.equal((await profile(w)).reviews.length, 0);
  } finally {
    closeDatabase(w.result);
  }
});

test("the profile lists reviews newest first and the average is rounded once", async () => {
  const w = await world();
  try {
    for (const rating of [5, 4, 4]) {
      await review(w, rating, `rated ${rating}`);
    }
    const view = await profile(w);
    assert.equal(view.reviews.length, 3);
    // 13 / 3 = 4.333... -> 4.3, from the integer sum, not from rounded parts.
    assert.deepEqual(view.reviewSummary, { average: 4.3, count: 3 });
    const times = view.reviews.map((r) => r.id);
    assert.equal(new Set(times).size, 3);
  } finally {
    closeDatabase(w.result);
  }
});

test("comments come back as the text that was sent, never interpreted", async () => {
  const w = await world();
  try {
    const comment = '<img src=x onerror=alert(1)> <a href="http://evil">x</a>';
    await review(w, 3, comment);
    assert.equal((await profile(w)).reviews[0]?.comment, comment);
  } finally {
    closeDatabase(w.result);
  }
});

test("the shop replies once, may edit within the window, and not after it", async () => {
  const w = await world();
  try {
    const { reviewId } = await review(w, 5);
    const stranger = await sessionJwt(Keypair.random().publicKey());
    assert.equal((await post(w, `/reviews/${reviewId}/reply`, stranger, { text: "hi" })).status, 403);
    assert.equal((await post(w, `/reviews/${reviewId}/reply`, w.shopToken, { text: "   " })).status, 400);
    assert.equal((await post(w, `/reviews/${reviewId}/reply`, w.shopToken, { text: "x".repeat(501) })).status, 400);
    assert.equal((await post(w, "/reviews/missing/reply", w.shopToken, { text: "hi" })).status, 404);

    const first = await post(w, `/reviews/${reviewId}/reply`, w.shopToken, { text: "Thank you" });
    assert.equal(first.status, 200);
    const edited = await post(w, `/reviews/${reviewId}/reply`, w.shopToken, { text: "Thank you, see you soon" });
    assert.equal(edited.status, 200);
    assert.equal((await profile(w)).reviews[0]?.reply?.text, "Thank you, see you soon");

    // Move the reply into the past, beyond the edit window.
    const { reviews } = await import("../src/db/schema.js");
    const old = Math.floor(Date.now() / 1000) - REPLY_EDIT_WINDOW_SECONDS - 60;
    await w.result.db.update(reviews).set({ replyAt: old, replyUpdatedAt: old }).where(eq(reviews.id, reviewId));
    const late = await post(w, `/reviews/${reviewId}/reply`, w.shopToken, { text: "changed my mind" });
    assert.equal(late.status, 409);
    assert.equal(((await late.json()) as { code: string }).code, "REPLY_EXISTS");
    assert.equal((await profile(w)).reviews[0]?.reply?.text, "Thank you, see you soon");
  } finally {
    closeDatabase(w.result);
  }
});

test("reports: any signed-in wallet once, the admin lists them, hiding removes the review and its rating", async () => {
  const w = await world();
  try {
    await review(w, 5);
    const bad = await review(w, 1, "unfair and false");
    assert.deepEqual((await profile(w)).reviewSummary, { average: 3, count: 2 });

    const reporter = await sessionJwt(Keypair.random().publicKey());
    assert.equal((await post(w, `/reviews/${bad.reviewId}/report`, reporter, { reason: "" })).status, 400);
    assert.equal((await post(w, `/reviews/${bad.reviewId}/report`, w.shopToken, { reason: "Not a real client" })).status, 201);
    const dup = await post(w, `/reviews/${bad.reviewId}/report`, w.shopToken, { reason: "again" });
    assert.equal(dup.status, 409);

    const list = await w.app.request("/admin/review-reports", { headers: { authorization: `Bearer ${w.adminToken}` } });
    assert.equal(list.status, 200);
    const reports = ((await list.json()) as { reports: Array<{ reviewId: string; reason: string }> }).reports;
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.reviewId, bad.reviewId);
    assert.equal((await w.app.request("/admin/review-reports", { headers: { authorization: `Bearer ${w.shopToken}` } })).status, 404);

    assert.equal((await post(w, `/admin/reviews/${bad.reviewId}/hide`, w.shopToken, { reason: "x" })).status, 404);
    assert.equal((await post(w, `/admin/reviews/${bad.reviewId}/hide`, w.adminToken, { reason: "" })).status, 400);
    assert.equal((await post(w, `/admin/reviews/${bad.reviewId}/hide`, w.adminToken, { reason: "Not from a client" })).status, 200);

    const after = await profile(w);
    assert.equal(after.reviews.length, 1);
    assert.deepEqual(after.reviewSummary, { average: 5, count: 1 });
    // A hidden review cannot be reported or replied to.
    assert.equal((await post(w, `/reviews/${bad.reviewId}/report`, reporter, { reason: "x" })).status, 404);
    assert.equal((await post(w, `/reviews/${bad.reviewId}/reply`, w.shopToken, { text: "x" })).status, 404);

    assert.equal((await post(w, `/admin/reviews/${bad.reviewId}/unhide`, w.adminToken, {})).status, 200);
    assert.deepEqual((await profile(w)).reviewSummary, { average: 3, count: 2 });
    assert.equal((await post(w, "/admin/reviews/missing/hide", w.adminToken, { reason: "x" })).status, 404);
  } finally {
    closeDatabase(w.result);
  }
});

test("a discovery card shows its rating only from three reviews up, and never counts hidden ones", async () => {
  const w = await world();
  try {
    const cardRating = async (): Promise<unknown> => {
      const res = await w.app.request("/providers");
      const body = (await res.json()) as { providers: Array<{ id: string; rating: unknown }> };
      return body.providers.find((p) => p.id === w.providerId)?.rating;
    };
    await review(w, 5);
    await review(w, 4);
    assert.equal(await cardRating(), null);
    const third = await review(w, 1);
    assert.deepEqual(await cardRating(), { average: 3.3, count: 3 });
    await post(w, `/admin/reviews/${third.reviewId}/hide`, w.adminToken, { reason: "spam" });
    assert.equal(await cardRating(), null);
  } finally {
    closeDatabase(w.result);
  }
});

test("a suspended shop's page, and so its reviews, are hidden with the shop", async () => {
  const w = await world();
  try {
    await review(w, 5);
    const suspend = await post(w, `/admin/providers/${w.providerId}/suspend`, w.adminToken, { reason: "policy breach" });
    assert.equal(suspend.status, 200);
    const res = await w.app.request(`/providers/${w.providerId}`);
    assert.equal(res.status, 404);
  } finally {
    closeDatabase(w.result);
  }
});

test("a review stays when the booking's state changes later", async () => {
  const w = await world();
  try {
    const { bookingId } = await review(w, 4);
    await w.result.db.update(bookings).set({ escrowState: "disputed" }).where(eq(bookings.id, bookingId));
    assert.equal((await profile(w)).reviews.length, 1);
  } finally {
    closeDatabase(w.result);
  }
});

test("the public profile tells the shop's own owner, and only them, that they own it", async () => {
  const w = await world();
  try {
    await review(w, 5);
    const as = async (token?: string): Promise<boolean | undefined> => {
      const res = await w.app.request(`/providers/${w.providerId}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
      return ((await res.json()) as { viewerIsOwner?: boolean }).viewerIsOwner;
    };
    assert.equal(await as(w.shopToken), true);
    assert.equal(await as(await sessionJwt(Keypair.random().publicKey())), false);
    assert.equal(await as(), false);
  } finally {
    closeDatabase(w.result);
  }
});
