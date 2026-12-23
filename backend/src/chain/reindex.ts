/**
 * Rebuilds `escrow_state` from a chosen start ledger.
 *
 * Events still inside the RPC retention window are replayed through the same
 * `processEvent` path the worker uses. Older ledgers fall back to reading
 * each known booking through the contract's read-only `get_booking` getter
 * and applying the returned state as a snapshot. The live worker cursor is
 * replaced only after a successful non-dry run.
 */
import { pathToFileURL } from "node:url";

import { getBookingById, listBookingIds, updateEscrowStateSync } from "../db/bookings.js";
import type { Db } from "../db/client.js";
import { setCursor } from "../db/cursor.js";
import {
  clearReindexProgress,
  getReindexProgress,
  setReindexProgress,
  type ReindexProgressRow,
} from "../db/reindexProgress.js";
import type { EscrowState } from "../db/schema.js";
import { processEvent } from "./event-worker.js";
import type { ChainEvent, FetchEvents } from "./events.js";

export const REINDEX_USAGE = `Usage: npm run reindex -w backend -- --start-ledger <n> [options]

Rebuild escrow state from a chosen ledger.

Options:
  --start-ledger <n>           First ledger to read (required)
  --dry-run                    Print differences without writing
  --contract-id <id>           Contract id to read (defaults to ESCROW_CONTRACT_ID)
  --allow-contract-mismatch    Allow a contract id different from the configured one
  --resume                     Continue a previously interrupted run
`;

export interface LedgerWindow {
  latestLedger: number;
  oldestLedger: number;
}

export interface OnChainBooking {
  client: string;
  professional: string;
  token: string;
  amount: string;
  cancelDeadline: number;
  state: "Locked" | "Released" | "Refunded" | "Disputed";
}

export type ReadBooking = (bookingId: string) => Promise<OnChainBooking | undefined>;

export interface ReindexOptions {
  db: Db;
  startLedger: number;
  contractId: string;
  configuredContractId: string;
  allowContractMismatch?: boolean;
  dryRun?: boolean;
  resume?: boolean;
  fetchEvents: FetchEvents;
  readBooking: ReadBooking;
  getLedgerWindow: () => Promise<LedgerWindow>;
  log?: (message: string) => void;
}

export interface ReindexSummary {
  applied: number;
  unchanged: number;
  anomalous: number;
  unreadable: number;
  cursor: string | undefined;
}

export class ReindexUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReindexUsageError";
  }
}

function defaultLog(message: string): void {
  console.error(message);
}

function escrowStateForChain(state: OnChainBooking["state"]): EscrowState {
  switch (state) {
    case "Locked":
      return "locked";
    case "Released":
      return "released";
    case "Refunded":
      return "refunded";
    case "Disputed":
      return "disputed";
  }
}

export function parseReindexArgs(argv: string[]): {
  startLedger?: number;
  dryRun: boolean;
  contractId?: string;
  allowContractMismatch: boolean;
  resume: boolean;
  help: boolean;
} {
  const parsed = {
    dryRun: false,
    allowContractMismatch: false,
    resume: false,
    help: false,
  } as {
    startLedger?: number;
    dryRun: boolean;
    contractId?: string;
    allowContractMismatch: boolean;
    resume: boolean;
    help: boolean;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--allow-contract-mismatch") parsed.allowContractMismatch = true;
    else if (arg === "--resume") parsed.resume = true;
    else if (arg === "--start-ledger") {
      const raw = argv[i + 1];
      i += 1;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0) {
        throw new ReindexUsageError(`--start-ledger must be a non-negative integer, got "${raw}"`);
      }
      parsed.startLedger = value;
    } else if (arg === "--contract-id") {
      parsed.contractId = argv[i + 1];
      i += 1;
    } else if (arg !== undefined) {
      throw new ReindexUsageError(`Unknown argument "${arg}"`);
    }
  }
  return parsed;
}

export async function runReindex(options: ReindexOptions): Promise<ReindexSummary> {
  const log = options.log ?? defaultLog;
  const dryRun = options.dryRun === true;

  if (options.contractId !== options.configuredContractId && !options.allowContractMismatch) {
    throw new ReindexUsageError(
      `Contract id ${options.contractId} differs from the configured ESCROW_CONTRACT_ID. ` +
        "Pass --allow-contract-mismatch to override.",
    );
  }

  const window = await options.getLedgerWindow();
  if (options.startLedger > window.latestLedger) {
    throw new ReindexUsageError(
      `Start ledger ${options.startLedger} is newer than the latest ledger ${window.latestLedger}.`,
    );
  }

  const summary: ReindexSummary = {
    applied: 0,
    unchanged: 0,
    anomalous: 0,
    unreadable: 0,
    cursor: undefined,
  };

  // A stored progress row means the previous invocation was interrupted.
  // It is continued only on `--resume`, and only for the same contract and
  // start ledger; otherwise the run stops instead of silently using the
  // stored values in place of the ones asked for.
  let progress: ReindexProgressRow | undefined;
  if (!dryRun) {
    progress = await getReindexProgress(options.db);
  }
  if (progress && !options.resume) {
    throw new ReindexUsageError(
      `An interrupted run from ledger ${progress.startLedger} is stored. Pass --resume to continue it.`,
    );
  }
  if (progress && (progress.contractId !== options.contractId || progress.startLedger !== options.startLedger)) {
    throw new ReindexUsageError(
      `The stored run is for contract ${progress.contractId} from ledger ${progress.startLedger}; ` +
        "resume it with the same --contract-id and --start-ledger.",
    );
  }

  const startLedger = progress?.startLedger ?? options.startLedger;
  const oldestLedger = progress?.oldestLedger ?? window.oldestLedger;
  const latestLedger = progress?.latestLedger ?? window.latestLedger;
  const needsSnapshot = startLedger < oldestLedger;
  let phase = progress?.phase ?? (needsSnapshot ? "snapshot" : "events");
  let lastBookingId = progress?.lastBookingId ?? null;
  let cursor = progress?.cursor ?? undefined;

  if (phase === "snapshot") {
    const ids = await listBookingIds(options.db);
    for (const bookingId of ids) {
      if (lastBookingId !== null && bookingId <= lastBookingId) continue;
      const readable = await applySnapshot(options, bookingId, dryRun, summary, log);
      if (!readable) continue;
      lastBookingId = bookingId;
      if (!dryRun) {
        await setReindexProgress(options.db, {
          startLedger,
          phase: "snapshot",
          cursor: cursor ?? null,
          lastBookingId,
          contractId: options.contractId,
          latestLedger,
          oldestLedger,
        });
      }
    }
    phase = "events";
    lastBookingId = null;
  }

  if (phase === "events") {
    const eventStart = Math.max(startLedger, oldestLedger);
    if (eventStart <= latestLedger) {
      let pages = 0;
      while (pages < 10_000) {
        pages += 1;
        const page = await options.fetchEvents(cursor);
        for (const event of page.events) {
          if (event.ledger < eventStart || event.ledger > latestLedger) continue;
          await applyEvent(options, event, dryRun, summary, log);
        }
        const previous = cursor;
        cursor = page.cursor;
        summary.cursor = cursor;
        if (!dryRun) {
          await setReindexProgress(options.db, {
            startLedger,
            phase: "events",
            cursor: cursor ?? null,
            lastBookingId: null,
            contractId: options.contractId,
            latestLedger,
            oldestLedger,
          });
        }
        if (page.events.length === 0 || cursor === previous) break;
      }
    }
  }

  // The live worker cursor is replaced only at the end of a successful run.
  // An unreadable booking means the rebuild is incomplete, so the previous
  // cursor stays and progress is kept for the next invocation.
  if (!dryRun && summary.unreadable === 0) {
    if (cursor !== undefined) {
      await setCursor(options.db, cursor);
    }
    await clearReindexProgress(options.db);
  }

  log(
    `[reindex] applied=${summary.applied} unchanged=${summary.unchanged} ` +
      `anomalous=${summary.anomalous} unreadable=${summary.unreadable}`,
  );
  return summary;
}

async function applyEvent(
  options: ReindexOptions,
  event: ChainEvent,
  dryRun: boolean,
  summary: ReindexSummary,
  log: (message: string) => void,
): Promise<void> {
  const booking = await getBookingById(options.db, event.bookingId);
  if (!booking) {
    summary.anomalous += 1;
    if (!dryRun) {
      await processEvent(options.db, event, log);
    } else {
      log(`[reindex] dry-run anomaly: "${event.eventType}" for unknown booking ${event.bookingId}`);
    }
    return;
  }

  if (dryRun) {
    const next = event.eventType === "locked" ? "locked" : event.eventType === "released" || event.eventType === "forfeited" ? "released" : "refunded";
    if (booking.escrowState === next) summary.unchanged += 1;
    else {
      summary.applied += 1;
      log(`[reindex] dry-run ${event.bookingId}: ${booking.escrowState ?? "null"} -> ${next}`);
    }
    return;
  }

  const outcome = await processEvent(options.db, event, log);
  if (outcome === "applied") summary.applied += 1;
  else if (outcome === "duplicate") summary.unchanged += 1;
  else summary.anomalous += 1;
}

async function applySnapshot(
  options: ReindexOptions,
  bookingId: string,
  dryRun: boolean,
  summary: ReindexSummary,
  log: (message: string) => void,
): Promise<boolean> {
  let onChain: OnChainBooking | undefined;
  try {
    onChain = await options.readBooking(bookingId);
  } catch (error) {
    summary.unreadable += 1;
    const reason = error instanceof Error ? error.message : String(error);
    log(`[reindex] unreadable booking ${bookingId}: ${reason}`);
    return false;
  }

  const booking = await getBookingById(options.db, bookingId);
  if (!booking) return true;

  if (!onChain) {
    summary.anomalous += 1;
    log(`[reindex] anomaly: booking ${bookingId} is in the database but the contract has never seen it`);
    return true;
  }

  const next = escrowStateForChain(onChain.state);
  if (booking.escrowState === next) {
    summary.unchanged += 1;
    return true;
  }

  summary.applied += 1;
  log(`[reindex] ${dryRun ? "dry-run " : ""}${bookingId}: ${booking.escrowState ?? "null"} -> ${next}`);
  if (!dryRun) {
    updateEscrowStateSync(options.db, bookingId, next);
  }
  return true;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.length === 0) {
    process.stdout.write(REINDEX_USAGE);
    return 0;
  }

  let parsed;
  try {
    parsed = parseReindexArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${REINDEX_USAGE}`);
    return 1;
  }

  if (parsed.help || parsed.startLedger === undefined) {
    process.stdout.write(REINDEX_USAGE);
    return parsed.help ? 0 : 1;
  }

  const { config } = await import("../config.js");
  const { openDatabase } = await import("../db/client.js");
  const { realReindexDeps } = await import("./reindex-live.js");
  const opened = openDatabase(config.databasePath);
  try {
    const contractId = parsed.contractId ?? config.escrowContractId;
    const deps = realReindexDeps(contractId, parsed.startLedger);
    const summary = await runReindex({
      db: opened.db,
      startLedger: parsed.startLedger,
      contractId,
      configuredContractId: config.escrowContractId,
      allowContractMismatch: parsed.allowContractMismatch,
      dryRun: parsed.dryRun,
      resume: parsed.resume,
      ...deps,
    });
    process.stdout.write(
      `applied=${summary.applied} unchanged=${summary.unchanged} anomalous=${summary.anomalous} unreadable=${summary.unreadable}\n`,
    );
    return summary.unreadable > 0 ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    opened.sqlite.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().then((code) => {
    process.exit(code);
  });
}
