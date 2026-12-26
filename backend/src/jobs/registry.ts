/**
 * Issue #264: every background job, declared once -- its name (the `jobs`
 * row it leases), interval, timeout, jitter and body. `runner.ts` runs
 * these under a database lease (`scheduler.ts`), on timers in a
 * long-lived process and inline, within a budget, on the serverless path.
 *
 * Adding a job means adding an entry here; nothing else schedules work.
 */
import type { ListEscrowsParams, ListEscrowsResponse } from "@trustless-work/escrow-js";

import type { AnchorFetchLike } from "../anchor/http.js";
import type { Db } from "../db/client.js";
import { runReconcilerOnce } from "../escrow/trustless-work/reconciler.js";
import { pollAnchorTransfersOnce } from "../services/anchorPoller.js";
import {
  bindTrustlessWorkCircuit,
  isTrustlessWorkCircuitBlocking,
  markReconcileCompleted,
} from "../escrow/trustless-work/circuit.js";
import { purgeRotatedRenewals, revokeIdlePactlySessions } from "../auth/sessions.js";
import { purgeExpiredIdempotencyResponses } from "../http/idempotency.js";
import { expireHolds } from "../services/booking.js";
import { config } from "../config.js";
import { processNotifications } from "../notifications/job.js";
import { createLogTransport, createWebhookTransport } from "../notifications/transports.js";
import type { NotificationTransport } from "../notifications/types.js";
import { reconcilePendingPaymentsOnce, type PaymentReconcilerDeps } from "../services/paymentReconciler.js";

/** Thrown by {@link JobContext.assertLease} once the job's lease is gone:
 * another instance may already be running it, so nothing more may be
 * written. */
export class LeaseLostError extends Error {
  constructor(jobName: string) {
    super(`lost the lease on job "${jobName}"; stopping before writing`);
    this.name = "LeaseLostError";
  }
}

/** Thrown by {@link JobContext.assertNotStopping} when the process is
 * shutting down. Not a failure: the run ends early and is due again. */
export class RunnerStoppingError extends Error {
  constructor(jobName: string) {
    super(`job "${jobName}" stopped early: the runner is shutting down`);
    this.name = "RunnerStoppingError";
  }
}

export interface JobContext {
  /** Throws {@link RunnerStoppingError} once the runner is stopping. Call
   * it between batches, never between a write and its bookkeeping. */
  assertNotStopping(): void;
  /** Throws {@link LeaseLostError} if the lease was lost (taken over after
   * expiry, or this run timed out). Call it right before writing. */
  assertLease(): void;
  /** Aborted when the lease is lost or the run times out. */
  signal: AbortSignal;
  /** Epoch ms when this run started. */
  startedAt: number;
}

export interface JobDefinition {
  /** The `jobs` row's primary key. */
  name: string;
  /** Base time between the starts of two runs, across all instances. */
  intervalMs: number;
  /** A run taking longer than this is abandoned and counted as a failure. */
  timeoutMs: number;
  /** Up to this much random delay is added to each next run, so instances
   * started together do not keep colliding. */
  jitterMs: number;
  /** Longest delay failures back off to. */
  maxBackoffMs: number;
  run(context: JobContext): Promise<void> | void;
}

/** The names of every job {@link buildJobRegistry} declares -- what the
 * admin listing reports as registered. */
export const JOB_NAMES = ["reconciler", "hold-expiry", "anchor-poll", "ttl-keeper", "event-worker", "native-reconciler", "payment-reconciler", "notifications"] as const;
export type JobName = (typeof JOB_NAMES)[number];

export const RECONCILER_INTERVAL_MS = 15_000;
export const HOLD_EXPIRY_INTERVAL_MS = 30_000;
export const ANCHOR_POLL_INTERVAL_MS = 15_000;
export const TTL_KEEPER_INTERVAL_MS = 60_000;
/** Event worker cadence. The native reconciler runs slower than this. */
export const EVENT_WORKER_INTERVAL_MS = 15_000;
export const NATIVE_RECONCILER_INTERVAL_MS = 60_000;
/** Issue #278: how often due notifications are delivered. */
export const NOTIFICATION_INTERVAL_MS = 10_000;

function defaultNotificationTransport(): NotificationTransport {
  if (config.notificationWebhookUrl) {
    return createWebhookTransport({ url: config.notificationWebhookUrl, secret: config.notificationWebhookSecret });
  }
  return createLogTransport();
}
export const PAYMENT_RECONCILER_INTERVAL_MS = 15_000;

export interface JobRegistryDeps {
  db: Db;
  log: (message: string) => void;
  listEscrows: (params: ListEscrowsParams) => Promise<ListEscrowsResponse>;
  reconcilerConfigComplete: () => boolean;
  reconcilerPlatformAddress?: string;
  reconcilerIntervalMs?: number;
  holdExpiryIntervalMs?: number;
  anchorPollIntervalMs?: number;
  anchorFetch?: AnchorFetchLike;
  now?: () => number;
  ttlKeeperIntervalMs?: number;
  /** Issue #219: whether the booking TTL keeper has what it needs. */
  ttlKeeperEnabled?: () => boolean;
  /** One keeper pass (`chain/ttl-keeper.ts`). */
  runTtlKeeper?: () => Promise<void>;
  /** When set, reconcile only this booking instead of every open booking. */
  bookingId?: string;
  /** Skip the Trustless Work reconcile (breaker open, or min interval). */
  skipReconcile?: boolean;
  eventWorkerIntervalMs?: number;
  nativeReconcilerIntervalMs?: number;
  /** The native escrow contract; empty leaves both chain jobs idle. */
  nativeContractId?: string;
  runEventWorker?: () => Promise<void>;
  runNativeReconciler?: () => Promise<void>;
  notificationIntervalMs?: number;
  /** Issue #278: where notifications are delivered (default: the signed
   * webhook when configured, otherwise the log). */
  notificationTransport?: NotificationTransport;
  paymentReconcilerIntervalMs?: number;
  paymentReconcilerDeps?: Pick<PaymentReconcilerDeps, "getTransaction" | "resolveUsdcAsset">;
  runPaymentReconciler?: () => Promise<void>;
}

function definition(name: JobName, intervalMs: number, timeoutMs: number, run: JobDefinition["run"]): JobDefinition {
  return {
    name,
    intervalMs,
    timeoutMs,
    // A tenth of the interval: enough to spread instances out, never
    // enough to noticeably delay a job.
    jitterMs: Math.round(intervalMs / 10),
    maxBackoffMs: Math.max(intervalMs, 10 * 60_000),
    run,
  };
}

/** The runner ticks: the Trustless Work reconciler (skipped, logged once,
 * while its config is incomplete), the hold-expiry double-sale sweep, and
 * the anchor poll for open deposits and cash-outs. */
export function buildJobRegistry(deps: JobRegistryDeps): JobDefinition[] {
  const { db, log } = deps;
  let warnedConfigIncomplete = false;

  const reconciler = definition("reconciler", deps.reconcilerIntervalMs ?? RECONCILER_INTERVAL_MS, 60_000, async (context) => {
    bindTrustlessWorkCircuit(db);
    if (!deps.reconcilerConfigComplete()) {
      if (!warnedConfigIncomplete) {
        log("[runner] reconciler tick skipped: Trustless Work config is incomplete (see .env.example)");
        warnedConfigIncomplete = true;
      }
      return;
    }
    warnedConfigIncomplete = false;
    if (deps.skipReconcile) {
      log("[runner] reconciler tick skipped: circuit open or reconcile completed within the minimum interval");
      return;
    }
    if (await isTrustlessWorkCircuitBlocking()) {
      log("[runner] reconciler tick skipped: Trustless Work circuit is open");
      return;
    }
    const result = await runReconcilerOnce({
      db,
      // The reconciler reads every page from Trustless Work before it
      // writes anything, so checking the lease after each read stops a
      // run that lost its lease before its first write.
      listEscrows: async (params) => {
        context.assertNotStopping();
        const page = await deps.listEscrows(params);
        context.assertLease();
        return page;
      },
      log,
      ...(deps.bookingId !== undefined ? { bookingId: deps.bookingId } : {}),
      ...(deps.reconcilerPlatformAddress !== undefined ? { platformAddress: deps.reconcilerPlatformAddress } : {}),
    });
    if (result.applied > 0 || result.anomalies > 0) {
      log(
        `[runner] reconciler tick: applied=${result.applied} duplicates=${result.duplicates} ` +
          `anomalies=${result.anomalies} skipped=${result.skipped}`,
      );
    }
    await markReconcileCompleted();
  });

  const holdExpiry = definition("hold-expiry", deps.holdExpiryIntervalMs ?? HOLD_EXPIRY_INTERVAL_MS, 30_000, (context) => {
    context.assertNotStopping();
    context.assertLease();
    expireHolds(db, Math.floor(Date.now() / 1000), log);
    revokeIdlePactlySessions(db);
    purgeRotatedRenewals(db);
    purgeExpiredIdempotencyResponses(db);
  });

  const anchorPoll = definition("anchor-poll", deps.anchorPollIntervalMs ?? ANCHOR_POLL_INTERVAL_MS, 60_000, async (context) => {
    context.assertLease();
    await pollAnchorTransfersOnce(db, {
      ...(deps.anchorFetch ? { fetchImpl: deps.anchorFetch } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
  });


  let warnedTtlKeeperSkipped = false;
  // Several ledger reads and transactions per pass: give it a few minutes.
  const ttlKeeper = definition("ttl-keeper", deps.ttlKeeperIntervalMs ?? TTL_KEEPER_INTERVAL_MS, 5 * 60_000, async (context) => {
    if (!deps.runTtlKeeper || !deps.ttlKeeperEnabled?.()) {
      if (!warnedTtlKeeperSkipped) {
        log("[runner] ttl-keeper tick skipped: native adapter is not selected or operations account is not configured");
        warnedTtlKeeperSkipped = true;
      }
      return;
    }
    warnedTtlKeeperSkipped = false;
    context.assertLease();
    await deps.runTtlKeeper();
  });


  const eventWorker = definition("event-worker", deps.eventWorkerIntervalMs ?? EVENT_WORKER_INTERVAL_MS, 60_000, async (context) => {
    if (!deps.nativeContractId || !deps.runEventWorker) return;
    context.assertLease();
    await deps.runEventWorker();
  });

  let warnedNativeSkipped = false;
  const nativeReconciler = definition(
    "native-reconciler",
    deps.nativeReconcilerIntervalMs ?? NATIVE_RECONCILER_INTERVAL_MS,
    2 * 60_000,
    async (context) => {
      if (!deps.nativeContractId || !deps.runNativeReconciler) {
        if (!warnedNativeSkipped) {
          log("[runner] native reconciler tick skipped: ESCROW_PROVIDER is not native or ESCROW_CONTRACT_ID is empty");
          warnedNativeSkipped = true;
        }
        return;
      }
      warnedNativeSkipped = false;
      context.assertLease();
      await deps.runNativeReconciler();
    },
  );

  const paymentReconciler = definition(
    "payment-reconciler",
    deps.paymentReconcilerIntervalMs ?? PAYMENT_RECONCILER_INTERVAL_MS,
    60_000,
    async (context) => {
      context.assertLease();
      if (deps.runPaymentReconciler) {
        await deps.runPaymentReconciler();
        return;
      }
      const summary = await reconcilePendingPaymentsOnce(db, {
        ...(deps.paymentReconcilerDeps ?? {}),
        now: Math.floor((deps.now?.() ?? Date.now()) / 1000),
        log,
      });
      if (summary.bookingsChecked + summary.cashOutsChecked > 0) {
        log(
          `[runner] payment-reconciler tick: bookings=${summary.bookingsChecked} cashOuts=${summary.cashOutsChecked} ` +
            `confirmed=${summary.confirmed} failed=${summary.failed} released=${summary.released} pending=${summary.pending} ` +
            `mismatched=${summary.mismatched} alreadySettled=${summary.alreadySettled}`,
        );
      }
    },
  );


  // Issue #278: one instance at a time holds this lease, so a due
  // notification is never claimed by two runners at once.
  const notificationsJob = definition(
    "notifications",
    deps.notificationIntervalMs ?? NOTIFICATION_INTERVAL_MS,
    60_000,
    async (context) => {
      context.assertLease();
      await processNotifications(db, deps.notificationTransport ?? defaultNotificationTransport(), { log });
    },
  );

  return [reconciler, holdExpiry, anchorPoll, ttlKeeper, eventWorker, nativeReconciler, paymentReconciler, notificationsJob];
}
