/**
 * The background jobs a running backend needs (never in tests unless a
 * test starts them, never inside `createApp`): the Trustless Work
 * reconciler and the hold-expiry double-sale sweep, declared in
 * `jobs/registry.ts`.
 *
 * Issue #264: every run happens under a lease in the `jobs` table
 * (`jobs/scheduler.ts`), so however many instances or overlapping
 * serverless requests are running, each job runs once per interval in
 * total, never twice at once. Each job keeps its own timer; a failed run is
 * logged, recorded, and retried after a growing backoff -- never allowed to
 * stop the timer or crash the process (the spec's own "Runner resilience"
 * I/O-matrix row). A job never overlaps itself: its next timer is armed
 * only once the current run has finished.
 */
import type { ListEscrowsParams, ListEscrowsResponse } from "@trustless-work/escrow-js";

import { config } from "./config.js";
import type { Db } from "./db/client.js";
import { releaseJobLease } from "./db/jobs.js";
import { realListEscrows } from "./escrow/trustless-work/reconciler.js";
import { buildJobRegistry, type JobDefinition } from "./jobs/registry.js";
import { delayUntilNextAttempt, newOwnerId, nextRunDelay, runJobUnderLease, type SchedulerOptions } from "./jobs/scheduler.js";

export { HOLD_EXPIRY_INTERVAL_MS, RECONCILER_INTERVAL_MS } from "./jobs/registry.js";

function defaultLog(message: string): void {
  console.error(message);
}

/** `true` only once every Trustless Work variable the adapter/reconciler
 * need is non-empty -- the reconciler job is skipped (logged once, not
 * every 15s) until then, the same "refuse before any network access when
 * config is incomplete" discipline `escrow/trustless-work/client.ts` and
 * `reconciler.ts` already enforce at the call level. */
function defaultTrustlessWorkConfigComplete(): boolean {
  return Boolean(config.trustlessWorkApiUrl && config.trustlessWorkApiKey && config.trustlessWorkPlatformAddress);
}

export interface StartRunnerOptions {
  log?: (message: string) => void;
  reconcilerIntervalMs?: number;
  holdExpiryIntervalMs?: number;
  /** Overrides the reconciler's own `listEscrows` read seam -- defaults to
   * the real Trustless Work call. A test injects a fake here to exercise a
   * real reconciler run without a live API key. */
  listEscrows?: (params: ListEscrowsParams) => Promise<ListEscrowsResponse>;
  /** Overrides the "is Trustless Work configured" check that decides
   * whether the reconciler job does anything -- defaults to the real
   * `config`-based check. */
  reconcilerConfigComplete?: () => boolean;
  /** Overrides the platform address `runReconcilerOnce` cross-checks every
   * row against -- defaults to `config.trustlessWorkPlatformAddress`. */
  reconcilerPlatformAddress?: string;
  /** Replaces the registry's jobs (tests only: the registry is the one
   * place real jobs are declared). */
  jobs?: JobDefinition[];
  /** This instance's lease owner id (default: host, pid, random suffix). */
  owner?: string;
  /** Lease length per job (default: its timeout plus 10 s). */
  leaseMs?: number;
  /** How long past expiry another instance waits before taking a lease
   * over (default 5 s), absorbing clock differences between instances. */
  skewToleranceMs?: number;
  now?: () => number;
  random?: () => number;
}

export interface RunnerHandle {
  /** Stops scheduling and resolves once any job that is running right now
   * has finished or reached its timeout. Its leases are released. */
  stop: () => Promise<void>;
}

function resolveJobs(db: Db, options: StartRunnerOptions, log: (message: string) => void): JobDefinition[] {
  return (
    options.jobs ??
    buildJobRegistry({
      db,
      log,
      listEscrows: options.listEscrows ?? realListEscrows(),
      reconcilerConfigComplete: options.reconcilerConfigComplete ?? defaultTrustlessWorkConfigComplete,
      ...(options.reconcilerPlatformAddress !== undefined ? { reconcilerPlatformAddress: options.reconcilerPlatformAddress } : {}),
      ...(options.reconcilerIntervalMs !== undefined ? { reconcilerIntervalMs: options.reconcilerIntervalMs } : {}),
      ...(options.holdExpiryIntervalMs !== undefined ? { holdExpiryIntervalMs: options.holdExpiryIntervalMs } : {}),
    })
  );
}

function schedulerOptions(options: StartRunnerOptions, log: (message: string) => void): SchedulerOptions {
  return {
    owner: options.owner ?? newOwnerId(),
    log,
    ...(options.now ? { now: options.now } : {}),
    ...(options.random ? { random: options.random } : {}),
    ...(options.leaseMs !== undefined ? { leaseMs: () => options.leaseMs! } : {}),
    ...(options.skewToleranceMs !== undefined ? { skewToleranceMs: options.skewToleranceMs } : {}),
  };
}

/**
 * Starts one timer per job. Each wakes, tries to take its job's lease, runs
 * it if it got it, and re-arms for when the job is next due -- which,
 * because the schedule lives in the `jobs` row, accounts for runs other
 * instances made. If the database itself fails (so not even the lease can
 * be taken), the failure is logged and this instance backs off on its own.
 */
export function startRunner(db: Db, options: StartRunnerOptions = {}): RunnerHandle {
  const log = options.log ?? defaultLog;
  const jobs = resolveJobs(db, options, log);
  const scheduler = schedulerOptions(options, log);
  const timers = new Map<string, NodeJS.Timeout>();
  const running = new Set<Promise<void>>();
  let stopped = false;

  function schedule(job: JobDefinition, delayMs: number, localFailures: number): void {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(job.name);
      const run = (async () => {
        let failures = localFailures;
        let delay: number;
        try {
          await runJobUnderLease(db, job, scheduler);
          failures = 0;
          delay = delayUntilNextAttempt(db, job, scheduler);
        } catch (error) {
          // The database refused even the lease (closed, locked past the
          // busy timeout): nothing could be recorded, so back off locally.
          failures += 1;
          log(`[runner] ${job.name} tick failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
          delay = nextRunDelay(job, failures, scheduler.random);
        }
        schedule(job, delay, failures);
      })();
      running.add(run);
      void run.finally(() => running.delete(run));
    }, delayMs);
    timer.unref?.();
    timers.set(job.name, timer);
  }

  for (const job of jobs) schedule(job, job.intervalMs, 0);

  return {
    async stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      // Each run is bounded by its own timeout, so this always settles.
      await Promise.allSettled([...running]);
      for (const job of jobs) {
        try {
          releaseJobLease(db, job.name, scheduler.owner);
        } catch {
          // Database already closed: the lease simply expires.
        }
      }
    },
  };
}

export interface RunJobsOnceOptions extends StartRunnerOptions {
  /** Total time this call may spend on jobs (default 10 s). A job only
   * starts if some budget is left, and its timeout is cut to what is. */
  budgetMs?: number;
}

export interface RunJobsOnceResult {
  /** Jobs this call ran. */
  ran: string[];
  /** Jobs not run: not due, leased elsewhere, or no budget left. */
  skipped: string[];
}

/**
 * The serverless path (`api/index.ts`), where a background timer does not
 * survive between requests: runs whichever jobs are due, each under its
 * lease, within `budgetMs`. Overlapping requests therefore never run the
 * same job twice, and a request whose budget is already spent runs none.
 */
export async function runRunnerTicksOnce(db: Db, options: RunJobsOnceOptions = {}): Promise<RunJobsOnceResult> {
  const log = options.log ?? defaultLog;
  const jobs = resolveJobs(db, options, log);
  const scheduler = schedulerOptions(options, log);
  const clock = options.now ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? 10_000);
  const result: RunJobsOnceResult = { ran: [], skipped: [] };
  for (const job of jobs) {
    const remaining = deadline - clock();
    if (remaining <= 0) {
      result.skipped.push(job.name);
      continue;
    }
    try {
      const outcome = await runJobUnderLease(db, job, scheduler, { timeoutMs: Math.min(job.timeoutMs, remaining) });
      (outcome.ran ? result.ran : result.skipped).push(job.name);
    } catch (error) {
      log(`[runner] ${job.name} tick failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      result.skipped.push(job.name);
    }
  }
  return result;
}
