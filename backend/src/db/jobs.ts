/**
 * Issue #264: the only place SQL touches the `jobs` table -- background
 * job leases and history. Every lease change is one statement, so two
 * instances can never both believe they hold the same job.
 *
 * Times are epoch milliseconds from the caller's own clock. Instances'
 * clocks can disagree, so an expired lease is only taken over once it has
 * been expired for `skewToleranceMs` by the taker's clock: a holder whose
 * clock runs a little behind keeps renewing well inside that margin (it
 * renews every third of its lease), so it is never pre-empted while alive.
 */
import { sql } from "drizzle-orm";

import type { Db } from "./client.js";
import { jobs } from "./schema.js";

export type JobRow = typeof jobs.$inferSelect;

export interface AcquireJobLeaseInput {
  name: string;
  owner: string;
  now: number;
  leaseMs: number;
  /** Extra time an expired lease must have been expired before another
   * instance takes it over. */
  skewToleranceMs: number;
  /** Take the lease even if the job is not due yet (`nextRunAt` ahead). */
  ignoreSchedule?: boolean;
}

/**
 * Takes the job's lease if it is free (or expired past the skew margin)
 * and the job is due, in one atomic upsert -- a job registered in code but
 * not yet in the table gets its row here. Returns `true` when this caller
 * now holds the lease; the row's `runCount` and `lastStartedAt` record the
 * start in the same statement.
 */
export function tryAcquireJobLease(db: Db, input: AcquireJobLeaseInput): boolean {
  const { name, owner, now, leaseMs, skewToleranceMs } = input;
  const due = input.ignoreSchedule ? sql`1` : sql`(${jobs.nextRunAt} IS NULL OR ${jobs.nextRunAt} <= ${now})`;
  const result = db.run(sql`
    INSERT INTO jobs (name, lease_owner, lease_expires_at, last_started_at, run_count)
    VALUES (${name}, ${owner}, ${now + leaseMs}, ${now}, 1)
    ON CONFLICT (name) DO UPDATE SET
      lease_owner = excluded.lease_owner,
      lease_expires_at = excluded.lease_expires_at,
      last_started_at = excluded.last_started_at,
      run_count = jobs.run_count + 1
    WHERE (jobs.lease_owner IS NULL OR jobs.lease_expires_at + ${skewToleranceMs} <= ${now})
      AND ${due}
  `);
  return result.changes === 1;
}

/** Extends a lease this owner still holds. `false` means it was lost
 * (expired and taken over): the job must stop before writing anything. */
export function renewJobLease(db: Db, name: string, owner: string, now: number, leaseMs: number): boolean {
  const result = db.run(sql`
    UPDATE jobs SET lease_expires_at = ${now + leaseMs}
    WHERE name = ${name} AND lease_owner = ${owner}
  `);
  return result.changes === 1;
}

/** `true` while `owner` still holds the job's lease. */
export function holdsJobLease(db: Db, name: string, owner: string): boolean {
  const row = db.get<{ one: number } | undefined>(sql`SELECT 1 AS one FROM jobs WHERE name = ${name} AND lease_owner = ${owner}`);
  return row !== undefined;
}

export interface FinishJobInput {
  name: string;
  owner: string;
  now: number;
  durationMs: number;
  /** When any instance may run the job next (backoff already applied). */
  nextRunAt: number;
  /** Null for a success. */
  error: string | null;
  /** Record the outcome but keep the lease until it expires: a run that
   * timed out may still be going, and releasing would let another instance
   * start the job alongside it. */
  keepLease?: boolean;
}

/** Records the run's outcome and releases the lease, in one statement, if
 * this owner still holds it. Returns `false` when the lease had been lost
 * -- the new holder's record is then left alone. */
export function finishJob(db: Db, input: FinishJobInput): boolean {
  const { name, owner, now, durationMs, nextRunAt, error } = input;
  const release = input.keepLease ? 0 : 1;
  const result = db.run(sql`
    UPDATE jobs SET
      lease_owner = CASE WHEN ${release} = 1 THEN NULL ELSE lease_owner END,
      lease_expires_at = CASE WHEN ${release} = 1 THEN NULL ELSE lease_expires_at END,
      next_run_at = ${nextRunAt},
      last_finished_at = ${now},
      last_duration_ms = ${durationMs},
      last_succeeded_at = CASE WHEN ${error} IS NULL THEN ${now} ELSE last_succeeded_at END,
      last_error = CASE WHEN ${error} IS NULL THEN last_error ELSE ${error} END,
      last_error_at = CASE WHEN ${error} IS NULL THEN last_error_at ELSE ${now} END,
      consecutive_failures = CASE WHEN ${error} IS NULL THEN 0 ELSE consecutive_failures + 1 END
    WHERE name = ${name} AND lease_owner = ${owner}
  `);
  return result.changes === 1;
}

/** Gives a lease back without recording a run (shutdown before the job
 * started, or a lease this instance no longer needs). */
export function releaseJobLease(db: Db, name: string, owner: string): void {
  db.run(sql`UPDATE jobs SET lease_owner = NULL, lease_expires_at = NULL WHERE name = ${name} AND lease_owner = ${owner}`);
}

export function getJob(db: Db, name: string): JobRow | undefined {
  return db.select().from(jobs).where(sql`${jobs.name} = ${name}`).get();
}

export interface JobStatus extends Omit<JobRow, "name"> {
  name: string;
  /** Declared in `src/jobs/registry.ts`. A row from a job since removed
   * from the code is still listed, with `registered: false`. */
  registered: boolean;
  /** True when a live lease is held right now. */
  running: boolean;
}

const EMPTY_ROW: Omit<JobRow, "name"> = {
  leaseOwner: null,
  leaseExpiresAt: null,
  nextRunAt: null,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastSucceededAt: null,
  lastDurationMs: null,
  lastError: null,
  lastErrorAt: null,
  consecutiveFailures: 0,
  runCount: 0,
};

/** Every registered job (even one that has never run, so has no row yet)
 * and every row in the table (even one no longer registered), by name. */
export function listJobStatus(db: Db, registeredNames: readonly string[], now: number = Date.now()): JobStatus[] {
  const rows = new Map(db.select().from(jobs).all().map((row) => [row.name, row]));
  const names = [...new Set([...registeredNames, ...rows.keys()])].sort();
  return names.map((name) => {
    const row = rows.get(name) ?? { name, ...EMPTY_ROW };
    return {
      ...row,
      registered: registeredNames.includes(name),
      running: row.leaseOwner !== null && row.leaseExpiresAt !== null && row.leaseExpiresAt > now,
    };
  });
}
