/**
 * Issue #280: background job state for the admin operations page, read from
 * the shared `jobs` table (issue #264) so it is the same on every instance.
 * `null` fields mean the job has not run yet.
 */
import type { Db } from "../db/client.js";
import { listJobStatus } from "../db/jobs.js";
import { JOB_NAMES } from "../jobs/registry.js";

export interface JobStatus {
  name: string;
  lastRunAt: number | null;
  lastOutcome: "ok" | "failed" | null;
  lastDurationMs: number | null;
}

export function listJobStatuses(db: Db): JobStatus[] {
  return listJobStatus(db, JOB_NAMES).map((row) => {
    const failedLast = row.lastErrorAt !== null && (row.lastSucceededAt === null || row.lastErrorAt > row.lastSucceededAt);
    return {
      name: row.name,
      lastRunAt: row.lastStartedAt,
      lastOutcome: failedLast ? "failed" : row.lastSucceededAt !== null ? "ok" : null,
      lastDurationMs: row.lastDurationMs,
    };
  });
}
