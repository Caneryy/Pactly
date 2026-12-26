/**
 * Issue #358: how reviews are worded and gated in the UI. Pure, so it can be
 * tested without a browser. The server decides; these only mirror its limits
 * so a form can say "too long" before a request is made.
 */
import type { ReviewReply, ReviewSummary } from "../api/types";

export const MAX_REPLY_LENGTH = 500;
export const MAX_REPORT_REASON_LENGTH = 500;
/** Mirrors `REPLY_EDIT_WINDOW_SECONDS` in `backend/src/services/reviews.ts`. */
export const REPLY_EDIT_WINDOW_SECONDS = 15 * 60;

/** "4.3 (12 reviews)", "5.0 (1 review)", or "No reviews yet". */
export function summaryLabel(summary: ReviewSummary | undefined | null): string {
  if (!summary || summary.count === 0 || summary.average === null) return "No reviews yet";
  return `${summary.average.toFixed(1)} (${summary.count} ${summary.count === 1 ? "review" : "reviews"})`;
}

/** Five symbols for a whole-number rating, e.g. 4 -> "★★★★☆". */
export function starsFor(rating: number): string {
  const whole = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(whole) + "☆".repeat(5 - whole);
}

/** May the shop still change this reply? A new reply is always allowed. */
export function canEditReply(reply: ReviewReply | null, nowSeconds: number): boolean {
  if (!reply) return true;
  return nowSeconds - reply.createdAt <= REPLY_EDIT_WINDOW_SECONDS;
}

/** Why a reply or report text cannot be sent yet, or undefined if it can. */
export function textProblem(text: string, max: number, what: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return `Write a ${what} first.`;
  if (trimmed.length > max) return `A ${what} can be at most ${max} characters.`;
  return undefined;
}
