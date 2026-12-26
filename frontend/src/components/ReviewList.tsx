import { useState } from "react";

import type { ProviderReview, ReviewSummary } from "../api/types";
import {
  MAX_REPLY_LENGTH,
  MAX_REPORT_REASON_LENGTH,
  canEditReply,
  starsFor,
  summaryLabel,
  textProblem,
} from "../lib/reviews";

export interface ReviewListProps {
  reviews: ProviderReview[];
  summary?: ReviewSummary;
  /** True for the shop's own owner: shows the reply form. */
  canReply?: boolean;
  /** Signed-in visitors may report a review. */
  canReport?: boolean;
  /** UTC epoch seconds, injectable so the edit window can be tested. */
  nowSeconds?: number;
  onReply?: (reviewId: string, text: string) => Promise<void>;
  onReport?: (reviewId: string, reason: string) => Promise<void>;
}

function formatDate(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10);
}

function TextForm({
  label,
  max,
  initial,
  submitLabel,
  onSubmit,
}: {
  label: string;
  max: number;
  initial: string;
  submitLabel: string;
  onSubmit: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const problem = textProblem(text, max, label.toLowerCase());

  async function submit(): Promise<void> {
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(text.trim());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="review__form">
      <label>
        {label}
        <textarea value={text} maxLength={max + 50} rows={3} onChange={(event) => setText(event.target.value)} />
      </label>
      <button type="button" className="button-secondary" disabled={busy} onClick={() => void submit()}>
        {busy ? "Saving…" : submitLabel}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

/** The shop page's reviews: average and count, then each review newest first.
 * Every comment and reply is rendered as text (React escapes it), never as
 * HTML or a link. */
export function ReviewList({
  reviews,
  summary,
  canReply = false,
  canReport = false,
  nowSeconds = Math.floor(Date.now() / 1000),
  onReply,
  onReport,
}: ReviewListProps) {
  const [replying, setReplying] = useState<string | undefined>();
  const [reporting, setReporting] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();

  return (
    <section aria-labelledby="reviews-heading" className="reviews">
      <h2 id="reviews-heading" style={{ fontSize: "var(--text-18)" }}>
        Reviews
      </h2>
      <p className="reviews__summary">{summaryLabel(summary)}</p>
      {notice && <p role="status">{notice}</p>}
      {reviews.length === 0 ? (
        <p>No reviews yet. Only clients whose session was delivered can leave one.</p>
      ) : (
        <ul className="reviews__list">
          {reviews.map((review) => (
            <li key={review.id} className="review">
              <p className="review__head">
                <span aria-label={`${review.rating} out of 5`}>{starsFor(review.rating)}</span>{" "}
                <time dateTime={formatDate(review.createdAt)}>{formatDate(review.createdAt)}</time>
              </p>
              {review.comment && <p className="review__comment">{review.comment}</p>}
              {review.reply && (
                <blockquote className="review__reply">
                  <strong>Reply from the shop</strong>
                  <p>{review.reply.text}</p>
                </blockquote>
              )}
              {canReply && onReply && canEditReply(review.reply, nowSeconds) && (
                replying === review.id ? (
                  <TextForm
                    label="Reply"
                    max={MAX_REPLY_LENGTH}
                    initial={review.reply?.text ?? ""}
                    submitLabel={review.reply ? "Save reply" : "Post reply"}
                    onSubmit={async (text) => {
                      await onReply(review.id, text);
                      setReplying(undefined);
                    }}
                  />
                ) : (
                  <button type="button" className="button-secondary" onClick={() => setReplying(review.id)}>
                    {review.reply ? "Edit reply" : "Reply"}
                  </button>
                )
              )}
              {canReport && onReport && (
                reporting === review.id ? (
                  <TextForm
                    label="Reason"
                    max={MAX_REPORT_REASON_LENGTH}
                    initial=""
                    submitLabel="Send report"
                    onSubmit={async (reason) => {
                      await onReport(review.id, reason);
                      setReporting(undefined);
                      setNotice("Report sent. Admins will review it.");
                    }}
                  />
                ) : (
                  <button type="button" className="button-secondary" onClick={() => setReporting(review.id)}>
                    Report this review
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
