/**
 * Story 4.4 / issue #3: one verified review per released booking.
 *
 * The reviewer is always the booking's own client, resolved from the
 * caller's wallet (never from a body field), and only a booking whose
 * deposit was released can be reviewed. The rest of the statuses -- open,
 * disputed, refunded, cancelled -- are refused before anything is written.
 */
import { randomUUID } from "node:crypto";

import {
  getReviewByBookingId,
  getReviewOwner,
  hasReviewReport,
  insertReview,
  insertReviewReport,
  listReviewReports,
  listReviewsForProvider,
  setReviewHidden,
  setReviewReply,
  toReviewView,
  type ReviewReportListItem,
  type ReviewView,
} from "../db/reviews.js";
import { getProviderProfileById } from "../db/providerProfiles.js";
import type { Db } from "../db/client.js";
import { getBookingForClient, BookingEscrowStateError } from "./booking.js";

/** How long a review's comment may be, stated in the validation error so a
 * caller never has to guess. */
export const MAX_REVIEW_COMMENT_LENGTH = 500;
const MIN_RATING = 1;
const MAX_RATING = 5;

export type { ReviewView };

export class ReviewExistsError extends Error {
  constructor(message = "This booking already has a review. You can only review it once.") {
    super(message);
    this.name = "ReviewExistsError";
  }
}

export class InvalidReviewError extends Error {
  readonly details: Record<string, string>;
  constructor(details: Record<string, string>) {
    super("One or more review values are invalid.");
    this.name = "InvalidReviewError";
    this.details = details;
  }
}

export function validateReviewInput(input: { rating: unknown; comment: unknown }): Record<string, string> {
  const details: Record<string, string> = {};
  if (
    typeof input.rating !== "number" ||
    !Number.isInteger(input.rating) ||
    input.rating < MIN_RATING ||
    input.rating > MAX_RATING
  ) {
    details.rating = `Rating must be a whole number from ${MIN_RATING} to ${MAX_RATING}.`;
  }
  if (typeof input.comment !== "string") {
    details.comment = `Comment must be text of at most ${MAX_REVIEW_COMMENT_LENGTH} characters.`;
  } else if (input.comment.trim().length > MAX_REVIEW_COMMENT_LENGTH) {
    details.comment = `Comment must be ${MAX_REVIEW_COMMENT_LENGTH} characters or fewer.`;
  }
  return details;
}

export interface CreateReviewInput {
  rating: unknown;
  comment: unknown;
}

/** `POST /bookings/:id/review`: the booking's own client, on a released
 * booking, once. A different wallet or a missing booking is the same
 * `404 BOOKING_NOT_FOUND` every other ownership check gives. */
export async function createReview(
  db: Db,
  bookingId: string,
  walletAddress: string,
  input: CreateReviewInput,
  now: number = Math.floor(Date.now() / 1000),
): Promise<ReviewView> {
  const booking = await getBookingForClient(db, bookingId, walletAddress);

  // A forfeit (no-show) and a dispute settled for the shop also end as
  // "released", so the chain-confirmed session count is what proves the
  // appointment was delivered.
  if (booking.escrowState !== "released" || booking.verifiedSessionCountedAt === null) {
    const reason =
      booking.escrowState === "refunded"
        ? "This booking was refunded, not delivered, so it cannot be reviewed."
        : "Only a booking whose session was delivered can be reviewed.";
    throw new BookingEscrowStateError(reason);
  }

  const details = validateReviewInput(input);
  if (Object.keys(details).length > 0) {
    throw new InvalidReviewError(details);
  }

  const existing = await getReviewByBookingId(db, bookingId);
  if (existing) {
    throw new ReviewExistsError();
  }

  const id = randomUUID();
  const comment = (input.comment as string).trim();
  await insertReview(db, {
    id,
    bookingId,
    clientWalletAddress: walletAddress,
    rating: input.rating as number,
    comment,
    createdAt: now,
  });
  return { id, bookingId, rating: input.rating as number, comment, createdAt: now, reply: null };
}

/** The public profile's review list -- newest first, with the booking id a
 * reader can link back to. */
export async function getProviderReviews(db: Db, providerProfileId: string): Promise<ReviewView[]> {
  const rows = await listReviewsForProvider(db, providerProfileId);
  return rows.map(toReviewView);
}

// ---- Issue #358: replies, reports and hiding --------------------------------

/** How long a reply may be. */
export const MAX_REPLY_LENGTH = 500;
/** How long after posting a reply the shop may still edit it. */
export const REPLY_EDIT_WINDOW_SECONDS = 15 * 60;
export const MAX_REPORT_REASON_LENGTH = 500;
export const MAX_HIDE_REASON_LENGTH = 500;

export class ReviewNotFoundError extends Error {
  constructor(message = "No review was found with that id.") {
    super(message);
    this.name = "ReviewNotFoundError";
  }
}

export class ReviewForbiddenError extends Error {
  constructor(message = "Only the shop this review is about can reply to it.") {
    super(message);
    this.name = "ReviewForbiddenError";
  }
}

export class InvalidReviewTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidReviewTextError";
  }
}

export class ReplyExistsError extends Error {
  constructor(message = "This review already has a reply, and the time to edit it has passed.") {
    super(message);
    this.name = "ReplyExistsError";
  }
}

export class ReviewReportExistsError extends Error {
  constructor(message = "You have already reported this review.") {
    super(message);
    this.name = "ReviewReportExistsError";
  }
}

function requireText(value: unknown, max: number, what: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > max) {
    throw new InvalidReviewTextError(`${what} must be text of 1 to ${max} characters.`);
  }
  return value.trim();
}

/** `POST /reviews/:id/reply`: the shop that owns the reviewed booking posts
 * one reply, and may edit it for {@link REPLY_EDIT_WINDOW_SECONDS}. A hidden
 * review cannot be replied to. */
export async function replyToReview(
  db: Db,
  reviewId: string,
  walletAddress: string,
  text: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<ReviewView> {
  const owner = await getReviewOwner(db, reviewId);
  if (!owner || owner.review.hiddenAt !== null) {
    throw new ReviewNotFoundError();
  }
  const profile = await getProviderProfileById(db, owner.providerProfileId);
  if (!profile || profile.walletAddress !== walletAddress) {
    throw new ReviewForbiddenError();
  }
  const reply = requireText(text, MAX_REPLY_LENGTH, "Reply");

  const { review } = owner;
  if (review.replyAt !== null && now - review.replyAt > REPLY_EDIT_WINDOW_SECONDS) {
    throw new ReplyExistsError();
  }
  const replyAt = review.replyAt ?? now;
  await setReviewReply(db, reviewId, { text: reply, replyAt, replyUpdatedAt: now });
  return toReviewView({ ...review, replyText: reply, replyAt, replyUpdatedAt: now });
}

/** `POST /reviews/:id/report`: any signed-in wallet reports a visible review
 * once. Reporting changes nothing about the review itself. */
export async function reportReview(
  db: Db,
  reviewId: string,
  walletAddress: string,
  reason: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ reportId: string }> {
  const owner = await getReviewOwner(db, reviewId);
  if (!owner || owner.review.hiddenAt !== null) {
    throw new ReviewNotFoundError();
  }
  const text = requireText(reason, MAX_REPORT_REASON_LENGTH, "Report reason");
  if (await hasReviewReport(db, reviewId, walletAddress)) {
    throw new ReviewReportExistsError();
  }
  const reportId = randomUUID();
  try {
    await insertReviewReport(db, { id: reportId, reviewId, reportedByWallet: walletAddress, reason: text, createdAt: now });
  } catch (error) {
    // Two reports from the same wallet at once: the second hits the unique
    // constraint and gets the same answer as a later repeat.
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) throw new ReviewReportExistsError();
    throw error;
  }
  return { reportId };
}

/** `POST /admin/reviews/:id/hide`: records why; the review drops out of the
 * public list and every average. Hiding twice is a no-op update. */
export async function hideReview(
  db: Db,
  reviewId: string,
  reason: unknown,
  now: number = Math.floor(Date.now() / 1000),
): Promise<void> {
  const owner = await getReviewOwner(db, reviewId);
  if (!owner) throw new ReviewNotFoundError();
  const text = requireText(reason, MAX_HIDE_REASON_LENGTH, "Hide reason");
  await setReviewHidden(db, reviewId, { at: now, reason: text });
}

/** `POST /admin/reviews/:id/unhide`: puts a hidden review back. */
export async function unhideReview(db: Db, reviewId: string): Promise<void> {
  const owner = await getReviewOwner(db, reviewId);
  if (!owner) throw new ReviewNotFoundError();
  await setReviewHidden(db, reviewId, null);
}

export function listReviewReportsForAdmin(
  db: Db,
  page: { limit?: number; offset?: number } = {},
): Promise<ReviewReportListItem[]> {
  return listReviewReports(db, page);
}
