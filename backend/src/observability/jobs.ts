/**
 * Issue #280: lightweight in-process registry of background job state so the
 * admin operations page can show whether jobs are running. Survives only
 * within one process; the route reports `null` when no job has run yet.
 */
export interface JobStatus {
  name: string;
  lastRunAt: number | null;
  lastOutcome: "ok" | "failed" | null;
  lastDurationMs: number | null;
}

const jobs = new Map<string, JobStatus>();

export function recordJobRun(name: string, outcome: "ok" | "failed", durationMs: number, at = Date.now()): void {
  jobs.set(name, { name, lastRunAt: at, lastOutcome: outcome, lastDurationMs: durationMs });
}

export function listJobStatuses(): JobStatus[] {
  return [...jobs.values()].sort((a, b) => a.name.localeCompare(b.name));
}
