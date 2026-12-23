/**
 * Story 4.4 / issue #3: the one-review-per-booking rows. The schema's own
 * unique `booking_id` is the database-level guarantee; `services/reviews.ts`
 * is the layer that turns it into the route's own `409` and enforces the
 * "released booking, client only" preconditions, so nothing here decides
 * who may write a review.
 *
 * Issue #358 adds the shop's one public reply, an admin's hide, and reports.
 * A hidden review is never listed publicly and never counts toward an
 * average (`HIDDEN` below is the one place that rule lives).
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Db } from "./client.js";
import { bookings, reviewReports, reviews } from "./schema.js";

export type ReviewRow = typeof reviews.$inferSelect;

export interface NewReview {
  id: string;
  bookingId: string;
  clientWalletAddress: string;
  rating: number;
  comment: string;
  createdAt: number;
}

export async function getReviewByBookingId(db: Db, bookingId: string): Promise<ReviewRow | undefined> {
  const rows = await db.select().from(reviews).where(eq(reviews.bookingId, bookingId)).limit(1);
  return rows[0];
}

export async function getReviewById(db: Db, reviewId: string): Promise<ReviewRow | undefined> {
  const rows = await db.select().from(reviews).where(eq(reviews.id, reviewId)).limit(1);
  return rows[0];
}

/** One query for a whole list of bookings -- the status lists' own N+1
 * avoidance, keyed by booking id. */
export async function getReviewsForBookings(db: Db, bookingIds: string[]): Promise<Map<string, ReviewRow>> {
  if (bookingIds.length === 0) return new Map();
  const rows = await db.select().from(reviews).where(inArray(reviews.bookingId, bookingIds));
  return new Map(rows.map((row) => [row.bookingId, row]));
}

export async function insertReview(db: Db, values: NewReview): Promise<void> {
  await db.insert(reviews).values(values);
}

export interface ProviderReviewRow {
  id: string;
  bookingId: string;
  rating: number;
  comment: string;
  createdAt: number;
  replyText?: string | null;
  replyAt?: number | null;
  replyUpdatedAt?: number | null;
}

/** The shop's one public reply, as a reader sees it. */
export interface ReviewReply {
  text: string;
  createdAt: number;
  updatedAt: number;
}

/** The one HTTP-facing review shape -- shared by the provider profile's
 * public list, the booking status lists and `GET /bookings/:id`, so they can
 * never drift apart. */
export interface ReviewView {
  id: string;
  bookingId: string;
  rating: number;
  comment: string;
  createdAt: number;
  reply: ReviewReply | null;
}

export function toReviewView(row: ProviderReviewRow): ReviewView {
  return {
    id: row.id,
    bookingId: row.bookingId,
    rating: row.rating,
    comment: row.comment,
    createdAt: row.createdAt,
    reply:
      row.replyText != null && row.replyAt != null
        ? { text: row.replyText, createdAt: row.replyAt, updatedAt: row.replyUpdatedAt ?? row.replyAt }
        : null,
  };
}

/** Every visible review for a provider's bookings, newest first. Joined
 * through `bookings` so a review can never be listed against a provider it
 * does not belong to, and so the row carries the booking id a reader can
 * link to. */
export async function listReviewsForProvider(db: Db, providerProfileId: string): Promise<ProviderReviewRow[]> {
  return db
    .select({
      id: reviews.id,
      bookingId: reviews.bookingId,
      rating: reviews.rating,
      comment: reviews.comment,
      createdAt: reviews.createdAt,
      replyText: reviews.replyText,
      replyAt: reviews.replyAt,
      replyUpdatedAt: reviews.replyUpdatedAt,
    })
    .from(reviews)
    .innerJoin(bookings, eq(reviews.bookingId, bookings.id))
    .where(and(eq(bookings.providerProfileId, providerProfileId), isNull(reviews.hiddenAt)))
    .orderBy(desc(reviews.createdAt), desc(reviews.id));
}

/** Count and rating sum of the visible reviews of each shop, from integers,
 * so the average is rounded once by the caller. */
export async function getReviewTotalsByProvider(
  db: Db,
  providerProfileIds: string[],
): Promise<Map<string, { count: number; ratingSum: number }>> {
  const totals = new Map<string, { count: number; ratingSum: number }>();
  if (providerProfileIds.length === 0) return totals;
  const rows = await db
    .select({
      providerProfileId: bookings.providerProfileId,
      count: sql<number>`count(*)`,
      ratingSum: sql<number>`coalesce(sum(${reviews.rating}), 0)`,
    })
    .from(reviews)
    .innerJoin(bookings, eq(reviews.bookingId, bookings.id))
    .where(and(inArray(bookings.providerProfileId, providerProfileIds), isNull(reviews.hiddenAt)))
    .groupBy(bookings.providerProfileId);
  for (const row of rows) {
    totals.set(row.providerProfileId, { count: Number(row.count), ratingSum: Number(row.ratingSum) });
  }
  return totals;
}

/** The provider a review belongs to (through its booking), or undefined. */
export async function getReviewOwner(
  db: Db,
  reviewId: string,
): Promise<{ review: ReviewRow; providerProfileId: string } | undefined> {
  const rows = await db
    .select({ review: reviews, providerProfileId: bookings.providerProfileId })
    .from(reviews)
    .innerJoin(bookings, eq(reviews.bookingId, bookings.id))
    .where(eq(reviews.id, reviewId))
    .limit(1);
  return rows[0];
}

export async function setReviewReply(
  db: Db,
  reviewId: string,
  values: { text: string; replyAt: number; replyUpdatedAt: number },
): Promise<void> {
  await db
    .update(reviews)
    .set({ replyText: values.text, replyAt: values.replyAt, replyUpdatedAt: values.replyUpdatedAt })
    .where(eq(reviews.id, reviewId));
}

export async function setReviewHidden(
  db: Db,
  reviewId: string,
  hidden: { at: number; reason: string } | null,
): Promise<void> {
  await db
    .update(reviews)
    .set({ hiddenAt: hidden?.at ?? null, hiddenReason: hidden?.reason ?? null })
    .where(eq(reviews.id, reviewId));
}

export async function hasReviewReport(db: Db, reviewId: string, wallet: string): Promise<boolean> {
  const rows = await db
    .select({ id: reviewReports.id })
    .from(reviewReports)
    .where(and(eq(reviewReports.reviewId, reviewId), eq(reviewReports.reportedByWallet, wallet)))
    .limit(1);
  return rows.length > 0;
}

export async function insertReviewReport(
  db: Db,
  values: { id: string; reviewId: string; reportedByWallet: string; reason: string; createdAt: number },
): Promise<void> {
  await db.insert(reviewReports).values(values);
}

export interface ReviewReportListItem {
  id: string;
  reviewId: string;
  reason: string;
  reportedByWallet: string;
  createdAt: number;
  review: { rating: number; comment: string; hiddenAt: number | null; hiddenReason: string | null };
  providerProfileId: string;
}

/** Admin view: every report, newest first, with the review it is about. */
/** Newest first, one page at a time (default 50, at most 200). */
export async function listReviewReports(
  db: Db,
  page: { limit?: number; offset?: number } = {},
): Promise<ReviewReportListItem[]> {
  const limit = Math.min(Math.max(Math.trunc(page.limit ?? 50), 1), 200);
  const offset = Math.max(Math.trunc(page.offset ?? 0), 0);
  const rows = await db
    .select({
      id: reviewReports.id,
      reviewId: reviewReports.reviewId,
      reason: reviewReports.reason,
      reportedByWallet: reviewReports.reportedByWallet,
      createdAt: reviewReports.createdAt,
      rating: reviews.rating,
      comment: reviews.comment,
      hiddenAt: reviews.hiddenAt,
      hiddenReason: reviews.hiddenReason,
      providerProfileId: bookings.providerProfileId,
    })
    .from(reviewReports)
    .innerJoin(reviews, eq(reviewReports.reviewId, reviews.id))
    .innerJoin(bookings, eq(reviews.bookingId, bookings.id))
    .orderBy(desc(reviewReports.createdAt), desc(reviewReports.id))
    .limit(limit)
    .offset(offset);
  return rows.map((row) => ({
    id: row.id,
    reviewId: row.reviewId,
    reason: row.reason,
    reportedByWallet: row.reportedByWallet,
    createdAt: row.createdAt,
    review: { rating: row.rating, comment: row.comment, hiddenAt: row.hiddenAt, hiddenReason: row.hiddenReason },
    providerProfileId: row.providerProfileId,
  }));
}
