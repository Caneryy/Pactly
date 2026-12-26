import { apiGet, apiPost } from "../client";
import type { ProviderReview, ReviewReportItem } from "../types";
import type { Session } from "../../wallet";

// Issue #358: reviews -- reply, report, and the admin queue.
export function replyToReview(reviewId: string, text: string, session: Session): Promise<{ review: ProviderReview }> {
  return apiPost<{ review: ProviderReview }>(`/reviews/${encodeURIComponent(reviewId)}/reply`, { text }, session.token);
}

export function reportReview(reviewId: string, reason: string, session: Session): Promise<{ reportId: string }> {
  return apiPost<{ reportId: string }>(`/reviews/${encodeURIComponent(reviewId)}/report`, { reason }, session.token);
}

export function getReviewReportsForAdmin(session: Session): Promise<{ reports: ReviewReportItem[] }> {
  return apiGet<{ reports: ReviewReportItem[] }>("/admin/review-reports", session.token);
}

export function hideReviewAsAdmin(reviewId: string, reason: string, session: Session): Promise<{ hidden: boolean }> {
  return apiPost<{ hidden: boolean }>(`/admin/reviews/${encodeURIComponent(reviewId)}/hide`, { reason }, session.token);
}

export function unhideReviewAsAdmin(reviewId: string, session: Session): Promise<{ hidden: boolean }> {
  return apiPost<{ hidden: boolean }>(`/admin/reviews/${encodeURIComponent(reviewId)}/unhide`, {}, session.token);
}
