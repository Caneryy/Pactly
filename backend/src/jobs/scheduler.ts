/**
 * Issue #264: runs one registered job under its database lease.
 *
 * 1. Take the lease in one atomic statement -- only if it is free (or its
 *    holder let it expire) and the job is due. Otherwise do nothing.
 * 2. Renew it every third of its length while the job runs. A renewal that
 *    finds the lease gone (another instance took it over after it expired)
 *    marks the run lost; the job's next `assertLease()` throws before it
 *    writes anything.
 * 3. Abandon the run at its timeout: counted as a failure, its lease left
 *    to expire rather than released, since the work may still be going.
 * 4. Record the outcome and release the lease in one statement, setting
 *    when any instance may run the job next: the interval plus jitter after
 *    a success, an exponentially growing delay after consecutive failures.
 */
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

import type { Db } from "../db/client.js";
import { finishJob, getJob, holdsJobLease, releaseJobLease, renewJobLease, tryAcquireJobLease } from "../db/jobs.js";
import { LeaseLostError, RunnerStoppingError, type JobContext, type JobDefinition } from "./registry.js";

export interface SchedulerOptions {
  /** Unique per runner instance (default: host, pid and a random suffix). */
  owner: string;
  log: (message: string) => void;
  now?: () => number;
  random?: () => number;
  /** Lease length; defaults to the job's timeout plus 10 s, so a job that
   * stops renewing (a blocked event loop) still holds it until timeout. */
  leaseMs?: (job: JobDefinition) => number;
  /** How long past expiry another instance waits before taking a lease
   * over, to absorb clock differences between instances (default 5 s). */
  skewToleranceMs?: number;
  /** `true` once the runner is stopping; jobs see it between batches. */
  isStopping?: () => boolean;
}

export function newOwnerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export const DEFAULT_SKEW_TOLERANCE_MS = 5_000;

function defaultLeaseMs(job: JobDefinition): number {
  return job.timeoutMs + 10_000;
}

/** Delay before the next run after `failures` consecutive failures (0 after
 * a success): the interval, then doubling per failure up to the cap, plus
 * up to `jitterMs` of random spread. */
export function nextRunDelay(job: JobDefinition, failures: number, random: () => number = Math.random): number {
  const base = failures === 0 ? job.intervalMs : Math.min(job.intervalMs * 2 ** failures, job.maxBackoffMs);
  return base + Math.floor(random() * (job.jitterMs + 1));
}

export type JobRunOutcome =
  /** The lease was held elsewhere, or the job was not due. */
  | { ran: false }
  | { ran: true; status: "succeeded" | "failed" | "timed-out" | "lost" | "stopped"; error?: string };

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/** Runs `job` once if this instance can take its lease. Database errors
 * while taking the lease propagate (the caller logs them and backs off);
 * everything the job itself throws is caught and recorded. */
export async function runJobUnderLease(
  db: Db,
  job: JobDefinition,
  options: SchedulerOptions,
  run: { timeoutMs?: number; ignoreSchedule?: boolean } = {},
): Promise<JobRunOutcome> {
  const clock = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const leaseMs = (options.leaseMs ?? defaultLeaseMs)(job);
  const startedAt = clock();
  const acquired = tryAcquireJobLease(db, {
    name: job.name,
    owner: options.owner,
    now: startedAt,
    leaseMs,
    skewToleranceMs: options.skewToleranceMs ?? DEFAULT_SKEW_TOLERANCE_MS,
    ...(run.ignoreSchedule ? { ignoreSchedule: true } : {}),
  });
  if (!acquired) return { ran: false };
  const failuresBefore = getJob(db, job.name)?.consecutiveFailures ?? 0;

  const controller = new AbortController();
  let lost = false;
  const lose = () => {
    if (lost) return;
    lost = true;
    controller.abort(new LeaseLostError(job.name));
  };
  const renewal = setInterval(() => {
    try {
      if (!renewJobLease(db, job.name, options.owner, clock(), leaseMs)) lose();
    } catch {
      lose();
    }
  }, Math.max(1, Math.floor(leaseMs / 3)));
  renewal.unref?.();

  const context: JobContext = {
    signal: controller.signal,
    startedAt,
    assertNotStopping() {
      if (options.isStopping?.()) throw new RunnerStoppingError(job.name);
    },
    assertLease() {
      if (!lost) {
        try {
          if (!holdsJobLease(db, job.name, options.owner)) lose();
        } catch {
          lose();
        }
      }
      if (lost) throw new LeaseLostError(job.name);
    },
  };

  const timeoutMs = run.timeoutMs ?? job.timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([
    Promise.resolve()
      .then(() => job.run(context))
      .then(
        () => ({ error: null as unknown }),
        (error: unknown) => ({ error: error ?? new Error("job failed") }),
      ),
    timedOut,
  ]);
  clearInterval(renewal);
  clearTimeout(timer);

  const finishedAt = clock();
  const durationMs = finishedAt - startedAt;

  if (outcome === "timeout") {
    // Stop the abandoned run from writing, and leave its lease to expire.
    lose();
    const error = `timed out after ${timeoutMs} ms`;
    options.log(`[runner] ${job.name} tick failed: ${error}`);
    finishJob(db, {
      name: job.name,
      owner: options.owner,
      now: finishedAt,
      durationMs,
      nextRunAt: Math.max(finishedAt, startedAt + nextRunDelay(job, failuresBefore + 1, random)),
      error,
      keepLease: true,
    });
    return { ran: true, status: "timed-out", error };
  }

  if (lost) {
    options.log(`[runner] ${job.name} lost its lease during the run; its remaining work was abandoned`);
    return { ran: true, status: "lost" };
  }

  if (outcome.error instanceof RunnerStoppingError) {
    // Neither a success nor a failure: leave the schedule as it was, so
    // whichever instance runs next picks the job up straight away.
    options.log(`[runner] ${job.name} stopped early: the runner is shutting down`);
    releaseJobLease(db, job.name, options.owner);
    return { ran: true, status: "stopped" };
  }

  const error = outcome.error === null ? null : describe(outcome.error);
  if (error !== null) options.log(`[runner] ${job.name} tick failed: ${error}`);
  const failures = error === null ? 0 : failuresBefore + 1;
  const recorded = finishJob(db, {
    name: job.name,
    owner: options.owner,
    now: finishedAt,
    durationMs,
    nextRunAt: Math.max(finishedAt, startedAt + nextRunDelay(job, failures, random)),
    error,
  });
  if (!recorded) {
    options.log(`[runner] ${job.name} lost its lease before recording its outcome`);
    return { ran: true, status: "lost" };
  }
  return error === null ? { ran: true, status: "succeeded" } : { ran: true, status: "failed", error };
}

/** How long until this instance should next try `job`: when it becomes
 * due, or when the current holder's lease (plus the skew margin) runs out
 * -- never longer than the job's interval, so a missed update is never
 * waited on for long. */
export function delayUntilNextAttempt(db: Db, job: JobDefinition, options: SchedulerOptions): number {
  const now = (options.now ?? Date.now)();
  const row = getJob(db, job.name);
  if (!row) return job.intervalMs;
  let at = row.nextRunAt ?? now;
  if (row.leaseOwner !== null && row.leaseExpiresAt !== null) {
    at = Math.max(at, Math.min(row.leaseExpiresAt + (options.skewToleranceMs ?? DEFAULT_SKEW_TOLERANCE_MS), now + job.intervalMs));
  }
  return Math.min(Math.max(1, at - now), job.intervalMs);
}
