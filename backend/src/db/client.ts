/**
 * Opens the SQLite database this backend mirrors chain and marketplace
 * state into. Every caller -- the real process and every test -- goes
 * through this so the schema is always migrated the same way (`client.ts`
 * never assumes `config.databasePath`; that wiring belongs to whatever
 * composes the process, not to this factory).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import { runMigrations } from "./migrations.js";
import * as schema from "./schema.js";

export type Db = ReturnType<typeof drizzle<typeof schema>>;

/** `Db` itself, or the transaction handle `Db["transaction"]` hands its
 * callback -- both expose the same query-builder surface, so a write
 * helper that needs to participate in a caller's transaction (see
 * `chain/event-worker.ts`'s atomic dedupe-insert-plus-escrow-write) can
 * accept either. better-sqlite3 transactions are synchronous end to end
 * (no `await` inside the callback -- see the `*Sync` helpers in
 * `bookings.ts`/`processedEvents.ts`), which is what this type exists to
 * make possible without duplicating each write path. */
export type DbOrTx = Db | (Parameters<Db["transaction"]>[0] extends (tx: infer TX) => unknown ? TX : never);

export interface OpenDatabaseResult {
  /** The raw better-sqlite3 handle -- closing it is the caller's job
   * (`closeDatabase`), since a long-lived process and a short-lived test
   * close it at different times. */
  sqlite: Database.Database;
  db: Db;
}

/** How long a connection waits for another connection's write lock before
 * giving up with `SQLITE_BUSY` (issue #263). Long enough to ride out any
 * single write this app makes -- a hold, a reconciler batch -- yet short
 * enough that a genuinely stuck writer still surfaces as an error. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

export interface OpenDatabaseOptions {
  /** Issue #263: a throwaway copy that lives for one request and is then
   * read back as a single file (the serverless entry, `api/index.ts`): no
   * write-ahead log, so every committed change is in the main file the
   * moment the connection closes. */
  ephemeral?: boolean;
  busyTimeoutMs?: number;
  /** Where a fallback from WAL is reported (default `console.warn`). */
  warn?: (message: string) => void;
}

/**
 * Issue #263: the pragmas a long-lived file database needs for this
 * workload -- HTTP requests and the runner's ticks writing from the same
 * process, and maintenance commands (backup, check) reading from others.
 *
 * - `journal_mode = WAL`: readers never block the writer or each other, so
 *   a backup or a slow listing never stalls a hold. WAL is a property of
 *   the file and needs the `-shm` shared-memory file; on a filesystem that
 *   cannot provide it (some network mounts) SQLite stays in its rollback
 *   journal, which still works, and that fallback is reported.
 * - `busy_timeout`: a write that finds another connection writing waits
 *   instead of failing at once with "database is locked" (a 500).
 * - `synchronous = NORMAL`: in WAL mode this never corrupts the database
 *   and never loses a transaction to an application crash; only an OS crash
 *   or power cut can lose the last few commits. Acceptable here because
 *   the chain is the source of truth for money and the reconciler re-derives
 *   escrow state from it; `FULL` would fsync on every commit for no gain
 *   that matters to this app.
 */
function configureFileDatabase(sqlite: Database.Database, options: OpenDatabaseOptions): void {
  sqlite.pragma(`busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`);
  if (options.ephemeral) {
    // A file restored from elsewhere may carry WAL in its header; a
    // single-file copy must not leave committed pages in a `-wal` sibling.
    sqlite.pragma("journal_mode = DELETE");
    return;
  }
  const mode = String(sqlite.pragma("journal_mode = WAL", { simple: true })).toLowerCase();
  if (mode !== "wal") {
    (options.warn ?? console.warn)(
      `[db] write-ahead logging is unavailable for ${sqlite.name} (journal mode stayed "${mode}"); ` +
        "falling back to the rollback journal -- readers will briefly block writers",
    );
  }
  sqlite.pragma("synchronous = NORMAL");
}

/** Opens (creating if needed) the database at `path` and migrates it.
 * `path` is whatever the caller resolved -- this module never reads
 * `config` itself, so a test can point it at a temporary file without
 * touching the real one. In-memory databases get none of the file
 * pragmas: there is no journal to configure and no other connection to
 * wait for. */
export function openDatabase(path: string, options: OpenDatabaseOptions = {}): OpenDatabaseResult {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const sqlite = new Database(path);
  if (path !== ":memory:") {
    configureFileDatabase(sqlite, options);
  }
  runMigrations(sqlite);
  const db = drizzle(sqlite, { schema });
  useImmediateTransactions(db);
  return { sqlite, db };
}

/** Issue #263: every `db.transaction()` starts `BEGIN IMMEDIATE` unless the
 * caller asks otherwise. A deferred transaction takes the write lock only
 * at its first write, and if another connection got there first SQLite
 * fails it at once with `SQLITE_BUSY` -- the busy timeout cannot help,
 * because waiting could deadlock -- leaving it failed halfway. Taking the
 * lock up front makes a conflicting writer queue on the busy timeout
 * instead. Every transaction in this codebase writes, so nothing loses. */
function useImmediateTransactions(db: Db): void {
  const transaction = db.transaction.bind(db);
  db.transaction = ((fn, config) => transaction(fn, { behavior: "immediate", ...config })) as Db["transaction"];
}

/** Closes the connection, first folding the write-ahead log back into the
 * main file and truncating it (issue #263), so a stopped server leaves one
 * self-contained file behind. A checkpoint another connection is blocking
 * is skipped rather than waited on: the next open replays the log, which
 * is also what makes a process killed mid-checkpoint safe. */
export function closeDatabase(result: { sqlite: Database.Database; db?: Db }): void {
  const { sqlite } = result;
  if (sqlite.open && !sqlite.memory && !sqlite.readonly) {
    try {
      if (String(sqlite.pragma("journal_mode", { simple: true })).toLowerCase() === "wal") {
        sqlite.pragma("wal_checkpoint(TRUNCATE)");
      }
    } catch {
      // Busy or already failing: closing still checkpoints what it can.
    }
  }
  sqlite.close();
}

/** Db instance exported for convenience. Used by passkey auth module when
 * a full openDatabase call isn't desired. */
export const db = openDatabase(":memory:").db;
