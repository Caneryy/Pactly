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

import type { AnchorFetchLike } from "./anchor/http.js";
import type BetterSqlite3 from "better-sqlite3";

import { config } from "./config.js";
import type { Db } from "./db/client.js";
import { releaseJobLease } from "./db/jobs.js";
import { realListEscrows } from "./escrow/trustless-work/reconciler.js";
import { buildJobRegistry, type JobDefinition } from "./jobs/registry.js";
import type { NotificationTransport } from "./notifications/types.js";
import { checkIntegrity, IntegrityCheckError, writeRotatingBackup } from "./db/maintenance.js";
import { delayUntilNextAttempt, newOwnerId, nextRunDelay, runJobUnderLease, type SchedulerOptions } from "./jobs/scheduler.js";

export { ANCHOR_POLL_INTERVAL_MS, HOLD_EXPIRY_INTERVAL_MS, PAYMENT_RECONCILER_INTERVAL_MS, RECONCILER_INTERVAL_MS, TTL_KEEPER_INTERVAL_MS } from "./jobs/registry.js";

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

/** Issue #219: the keeper only runs against the native contract, with an
 * operations account to pay the fees. */
function defaultTtlKeeperEnabled(): boolean {
  return config.escrowProvider === "native" && Boolean(config.escrowOpsSecret && config.escrowContractId);
}

async function runLiveTtlKeeper(db: Db, log: (message: string) => void): Promise<void> {
  const { runTtlKeeperOnce } = await import("./chain/ttl-keeper.js");
  const live = await import("./chain/ttl-keeper-live.js");
  await runTtlKeeperOnce({
    db,
    readEntries: live.liveReadEntries(config.escrowContractId),
    restoreEntry: live.liveRestoreEntry(config.escrowContractId),
    extendBooking: live.liveExtendBooking(config.escrowContractId),
    extendInstance: live.liveExtendInstance(config.escrowContractId),
    marginLedgers: config.ttlMarginLedgers,
    batchSize: config.ttlBatchSize,
    ceiling: config.ttlTickCeiling,
    log,
  });
}

/** Issue #226: the native contract's event worker and its reconciler
 * against contract storage. Imported lazily: both talk to the RPC. */
async function runLiveEventWorker(db: Db, log: (message: string) => void): Promise<void> {
  const { runEventWorkerOnce } = await import("./chain/event-worker.js");
  const { realFetchEvents } = await import("./chain/events.js");
  await runEventWorkerOnce({ db, fetchEvents: realFetchEvents(), log });
}

async function runLiveNativeReconciler(db: Db, log: (message: string) => void): Promise<void> {
  const { runNativeReconcilerOnce } = await import("./chain/reconciler.js");
  const { liveReadNativeBookings } = await import("./chain/reconciler-live.js");
  await runNativeReconcilerOnce({
    db,
    nativeContractId: config.escrowContractId,
    readBookings: liveReadNativeBookings(config.escrowContractId),
    log,
  });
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
  /** Issue #278: replaces the notification transport (tests). */
  notificationTransport?: NotificationTransport;
  notificationIntervalMs?: number;
  /** Overrides the platform address `runReconcilerOnce` cross-checks every
   * row against -- defaults to `config.trustlessWorkPlatformAddress`. */
  reconcilerPlatformAddress?: string;
  anchorPollIntervalMs?: number;
  anchorFetch?: AnchorFetchLike;
  ttlKeeperIntervalMs?: number;
  /** Overrides the skip check. Defaults to native provider + ops secret + contract id. */
  ttlKeeperEnabled?: () => boolean;
  /** Replaces the keeper pass itself (tests only). */
  runTtlKeeper?: () => Promise<void>;
  /** When set, reconcile only this booking instead of every open booking. */
  bookingId?: string;
  /** Skip the Trustless Work reconcile (breaker open, or min interval). */
  skipReconcile?: boolean;
  eventWorkerIntervalMs?: number;
  nativeReconcilerIntervalMs?: number;
  /** Replace the chain passes themselves (tests only). */
  runEventWorker?: () => Promise<void>;
  runNativeReconciler?: () => Promise<void>;
  paymentReconcilerIntervalMs?: number;
  paymentReconcilerDeps?: import("./services/paymentReconciler.js").PaymentReconcilerDeps;
  runPaymentReconciler?: () => Promise<void>;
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
  /** Issue #263: database upkeep (backups, integrity checks). Only the
   * long-lived process passes this; the serverless path never does. */
  maintenance?: RunnerMaintenanceOptions;
}

/** Issue #263: the database upkeep jobs. */
export interface RunnerMaintenanceOptions {
  /** The raw handle of the database `db` wraps -- backups read through it. */
  sqlite: BetterSqlite3.Database;
  /** Where rotating backups go; empty or absent turns the backup job off. */
  backupDir?: string;
  backupIntervalMs?: number;
  backupKeep?: number;
  integrityIntervalMs?: number;
  /** Called when a scheduled integrity check fails. Defaults to logging a
   * clear message and exiting the process: serving from a damaged file
   * would only spread the damage into new writes and backups. */
  onIntegrityFailure?: (error: IntegrityCheckError) => void;
}

const BACKUP_INTERVAL_MS = 60 * 60_000;
const BACKUP_KEEP = 24;
const INTEGRITY_INTERVAL_MS = 6 * 60 * 60_000;

function defaultIntegrityFailure(log: (message: string) => void): (error: IntegrityCheckError) => void {
  return (error) => {
    log(
      `[runner] ${error.message}. Stopping the server: restore the newest good backup with ` +
        "`npm run -w backend db:restore -- <backup file>` before starting it again.",
    );
    process.exit(1);
  };
}

function maintenanceJob(name: string, intervalMs: number, run: JobDefinition["run"]): JobDefinition {
  return {
    name,
    intervalMs,
    timeoutMs: 10 * 60_000,
    jitterMs: Math.round(intervalMs / 10),
    maxBackoffMs: Math.max(intervalMs, 10 * 60_000),
    run,
  };
}

/** Backups and integrity checks run under the same leases as every other
 * job, so instances sharing one database file write one backup per
 * interval between them. */
function maintenanceJobs(maintenance: RunnerMaintenanceOptions | undefined, log: (message: string) => void): JobDefinition[] {
  if (!maintenance) return [];
  const jobs: JobDefinition[] = [];
  const directory = maintenance.backupDir;
  if (directory) {
    jobs.push(
      maintenanceJob("backup", maintenance.backupIntervalMs ?? BACKUP_INTERVAL_MS, async (context) => {
        context.assertLease();
        const { path, pruned } = await writeRotatingBackup(maintenance.sqlite, directory, maintenance.backupKeep ?? BACKUP_KEEP);
        log(`[runner] backup written to ${path}${pruned.length > 0 ? `; pruned ${pruned.length} old backup(s)` : ""}`);
      }),
    );
  }
  const onFailure = maintenance.onIntegrityFailure ?? defaultIntegrityFailure(log);
  jobs.push(
    maintenanceJob("integrity-check", maintenance.integrityIntervalMs ?? INTEGRITY_INTERVAL_MS, () => {
      try {
        checkIntegrity(maintenance.sqlite);
      } catch (error) {
        if (error instanceof IntegrityCheckError) {
          onFailure(error);
          return;
        }
        throw error;
      }
    }),
  );
  return jobs;
}

export interface RunnerHandle {
  /** Stops scheduling and resolves once any job that is running right now
   * has finished, reached its next batch boundary or timed out. Its leases are released. */
  stop: () => Promise<void>;
}

function resolveJobs(db: Db, options: StartRunnerOptions, log: (message: string) => void): JobDefinition[] {
  return [...resolveRegistryJobs(db, options, log), ...maintenanceJobs(options.maintenance, log)];
}

function resolveRegistryJobs(db: Db, options: StartRunnerOptions, log: (message: string) => void): JobDefinition[] {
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
      ...(options.anchorPollIntervalMs !== undefined ? { anchorPollIntervalMs: options.anchorPollIntervalMs } : {}),
      ...(options.anchorFetch !== undefined ? { anchorFetch: options.anchorFetch } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.ttlKeeperIntervalMs !== undefined ? { ttlKeeperIntervalMs: options.ttlKeeperIntervalMs } : {}),
      ttlKeeperEnabled: options.ttlKeeperEnabled ?? defaultTtlKeeperEnabled,
      runTtlKeeper: options.runTtlKeeper ?? (() => runLiveTtlKeeper(db, log)),
      ...(options.bookingId !== undefined ? { bookingId: options.bookingId } : {}),
      ...(options.skipReconcile !== undefined ? { skipReconcile: options.skipReconcile } : {}),
      ...(options.eventWorkerIntervalMs !== undefined ? { eventWorkerIntervalMs: options.eventWorkerIntervalMs } : {}),
      ...(options.nativeReconcilerIntervalMs !== undefined ? { nativeReconcilerIntervalMs: options.nativeReconcilerIntervalMs } : {}),
      // Only the native adapter has a Pactly contract to read.
      nativeContractId: config.escrowProvider === "native" ? config.escrowContractId : "",
      runEventWorker: options.runEventWorker ?? (() => runLiveEventWorker(db, log)),
      runNativeReconciler: options.runNativeReconciler ?? (() => runLiveNativeReconciler(db, log)),
      ...(options.notificationTransport !== undefined ? { notificationTransport: options.notificationTransport } : {}),
      ...(options.notificationIntervalMs !== undefined ? { notificationIntervalMs: options.notificationIntervalMs } : {}),
      ...(options.paymentReconcilerIntervalMs !== undefined
        ? { paymentReconcilerIntervalMs: options.paymentReconcilerIntervalMs }
        : {}),
      ...(options.paymentReconcilerDeps !== undefined
        ? { paymentReconcilerDeps: options.paymentReconcilerDeps }
        : {}),
      ...(options.runPaymentReconciler !== undefined
        ? { runPaymentReconciler: options.runPaymentReconciler }
        : {}),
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
  let stopped = false;
  const scheduler: SchedulerOptions = { ...schedulerOptions(options, log), isStopping: () => stopped };
  const timers = new Map<string, NodeJS.Timeout>();
  const running = new Set<Promise<void>>();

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
