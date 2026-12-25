import { useEffect, useState } from "react";

import { getReviewReportsForAdmin, hideReviewAsAdmin, unhideReviewAsAdmin } from "../../api/hooks";
import type { ReviewReportItem } from "../../api/types";
import { PageMasthead } from "../../components/PageMasthead";
import { starsFor } from "../../lib/reviews";
import { useSession } from "../../session/SessionProvider";

/** `/admin/review-reports`: reported reviews, newest first. An admin hides one
 * with a recorded reason (it then drops out of the shop page and its average)
 * or puts it back. */
export function ReviewReportsPage() {
  const { session } = useSession();
  const [reports, setReports] = useState<ReviewReportItem[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [reason, setReason] = useState<Record<string, string>>({});

  async function load(): Promise<void> {
    if (!session) return;
    try {
      setReports((await getReviewReportsForAdmin(session)).reports);
    } catch {
      setError("Could not load the reports. Check that you are signed in as an admin.");
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function toggle(report: ReviewReportItem): Promise<void> {
    if (!session) return;
    setError(undefined);
    try {
      if (report.review.hiddenAt) {
        await unhideReviewAsAdmin(report.reviewId, session);
      } else {
        await hideReviewAsAdmin(report.reviewId, reason[report.reviewId] ?? "", session);
      }
      await load();
    } catch {
      setError("That did not work. A hide needs a reason.");
    }
  }

  return (
    <div className="page">
      <PageMasthead eyebrow="Admin" title="Reported reviews" />
      {error && <p role="alert">{error}</p>}
      {!session && <p>Sign in as an admin to see reported reviews.</p>}
      {reports?.length === 0 && <p>No reports.</p>}
      <ul>
        {reports?.map((report) => (
          <li key={report.id} className="card" style={{ marginBottom: "var(--space-4)" }}>
            <p>
              <span aria-label={`${report.review.rating} out of 5`}>{starsFor(report.review.rating)}</span>{" "}
              {report.review.comment}
            </p>
            <p>Reported: {report.reason}</p>
            {report.review.hiddenAt ? (
              <p>Hidden: {report.review.hiddenReason}</p>
            ) : (
              <label>
                Reason for hiding
                <input
                  value={reason[report.reviewId] ?? ""}
                  onChange={(event) => setReason({ ...reason, [report.reviewId]: event.target.value })}
                />
              </label>
            )}
            <button type="button" className="button-secondary" onClick={() => void toggle(report)}>
              {report.review.hiddenAt ? "Show again" : "Hide review"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
