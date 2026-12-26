/**
 * Issue #358: the average a reader sees. Ratings are integers, so the sum is
 * exact; the average is divided once and rounded once, to one decimal, at the
 * edge. Hidden reviews never reach this function (the db layer drops them).
 */
export interface ReviewSummary {
  /** One decimal place, or null when there are no reviews. */
  average: number | null;
  count: number;
}

/** A discovery card shows its rating only from this many reviews up. */
export const MIN_REVIEWS_FOR_CARD = 3;

export function summarizeReviews(reviews: ReadonlyArray<{ rating: number }>): ReviewSummary {
  if (reviews.length === 0) return { average: null, count: 0 };
  const sum = reviews.reduce((total, review) => total + review.rating, 0);
  return { average: Math.round((sum / reviews.length) * 10) / 10, count: reviews.length };
}
