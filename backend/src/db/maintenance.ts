/**
 * Issue #263: keeping the SQLite file safe while it is in use -- integrity
 * checks, consistent online backups with rotation, a verified restore, and
 * the lock file that tells maintenance commands a server has the database
 * open.
 *
 * Nothing here reads `config`; callers (`boot.ts`, the runner,
 * `maintenanceCli.ts`, `seed/reset.ts`) pass paths and limits in, so tests
 * can point everything at throwaway files.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import Database from "better-sqlite3";

import { closeDatabase, openDatabase } from "./client.js";

// ---------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------

export class IntegrityCheckError extends Error {
  constructor(readonly target: string, readonly problems: string[]) {
    super(`Database integrity check failed for ${target}: ${problems.slice(0, 5).join("; ")}`);
    this.name = "IntegrityCheckError";
  }
}

export interface IntegrityOptions {
  /** `integrity_check` (also verifies every index against its table) instead
   * of the faster `quick_check`. */
  full?: boolean;
}

/** Throws {@link IntegrityCheckError} unless SQLite reports the open
 * database as sound. */
export function checkIntegrity(sqlite: Database.Database, options: IntegrityOptions = {}): void {
  let rows: unknown[];
  try {
    rows = sqlite.pragma(options.full ? "integrity_check" : "quick_check", { simple: false }) as unknown[];
  } catch (error) {
    // A badly damaged file can fail the check itself ("database disk image
    // is malformed") rather than report problems.
    throw new IntegrityCheckError(sqlite.name, [(error as Error).message]);
  }
  const problems = rows.map((row) => String(Object.values(row as Record<string, unknown>)[0]));
  if (problems.length !== 1 || problems[0] !== "ok") {
    throw new IntegrityCheckError(sqlite.name, problems);
  }
}

/** {@link checkIntegrity} on a file that is not open yet -- a backup, or a
 * file about to be restored. A file that is not a database at all fails
 * here too. */
export function checkFileIntegrity(path: string, options: IntegrityOptions = {}): void {
  let sqlite: Database.Database | undefined;
  try {
    sqlite = new Database(path, { readonly: true, fileMustExist: true });
    checkIntegrity(sqlite, options);
  } catch (error) {
    if (error instanceof IntegrityCheckError) throw error;
    throw new IntegrityCheckError(path, [(error as Error).message]);
  } finally {
    sqlite?.close();
  }
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

function removeQuietly(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

/**
 * Writes a consistent copy of the open database to `destination` while
 * other connections keep reading and writing, using SQLite's online backup
 * (better-sqlite3's `backup()`). The copy reflects one committed state:
 * a transaction still open elsewhere is simply not in it, however long it
 * runs.
 *
 * The copy is written to a temporary sibling, checked, and only then
 * renamed into place, so a failure part-way (a full disk, a killed process)
 * never leaves a truncated file under the real name, and never touches an
 * earlier backup.
 */
export async function backupDatabase(sqlite: Database.Database, destination: string): Promise<{ path: string; bytes: number }> {
  mkdirSync(dirname(destination), { recursive: true });
  const partial = `${destination}.partial-${process.pid}`;
  try {
    await sqlite.backup(partial);
    // The copy inherits the live file's WAL flag; make it a single
    // self-contained file, so opening a backup never leaves -wal/-shm
    // siblings behind (or strands them beside the temporary name).
    const copy = new Database(partial, { fileMustExist: true });
    try {
      copy.pragma("journal_mode = DELETE");
    } finally {
      copy.close();
    }
    checkFileIntegrity(partial);
    renameSync(partial, destination);
  } catch (error) {
    removeQuietly(partial);
    throw error;
  }
  return { path: destination, bytes: statSync(destination).size };
}

const BACKUP_NAME = /^pactly-\d{8}T\d{9}Z\.sqlite$/;

function backupName(at: Date): string {
  // 20261222T143005123Z: sorts by name in time order, unique to the millisecond.
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(".", "");
  return `pactly-${stamp}.sqlite`;
}

/** The rotating backups in `directory`, oldest first. Other files there
 * are never listed, so never pruned. */
export function listBackups(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => BACKUP_NAME.test(name))
    .sort()
    .map((name) => join(directory, name));
}

/** One timestamped backup into `directory`, then deletes all but the
 * newest `keep`. Pruning runs only after the new backup succeeded, so a
 * failed run never reduces how many good backups there are. */
export async function writeRotatingBackup(
  sqlite: Database.Database,
  directory: string,
  keep: number,
  now: Date = new Date(),
): Promise<{ path: string; pruned: string[] }> {
  const { path } = await backupDatabase(sqlite, join(directory, backupName(now)));
  const all = listBackups(directory);
  const pruned = all.slice(0, Math.max(0, all.length - Math.max(1, keep)));
  for (const old of pruned) rmSync(old, { force: true });
  return { path, pruned };
}

// ---------------------------------------------------------------------------
// The server lock
// ---------------------------------------------------------------------------

export class DatabaseInUseError extends Error {
  constructor(readonly databasePath: string, readonly pid: number) {
    super(
      `${databasePath} is open by a running backend (pid ${pid}). Stop that process first (Ctrl+C in its terminal), then run this again.`,
    );
    this.name = "DatabaseInUseError";
  }
}

export function serverLockPath(databasePath: string): string {
  return `${databasePath}.lock`;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else -- still alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid of a live server holding `databasePath` open, or `null`. A lock
 * left behind by a process that has since died is stale and ignored. */
export function findServerHoldingDatabase(databasePath: string): number | null {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(serverLockPath(databasePath), "utf8").trim(), 10);
  } catch {
    return null;
  }
  return Number.isInteger(pid) && pid > 0 && processIsAlive(pid) ? pid : null;
}

export interface ServerLock {
  release(): void;
}

/** Marks `databasePath` as held by this process until `release()`, so
 * `demo:reset` and `db:restore` refuse to replace the file underneath it.
 * Refuses if another live server already holds it. */
export function acquireServerLock(databasePath: string): ServerLock {
  const holder = findServerHoldingDatabase(databasePath);
  if (holder !== null && holder !== process.pid) {
    throw new DatabaseInUseError(databasePath, holder);
  }
  const path = serverLockPath(databasePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${process.pid}\n`);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path, { force: true });
      } catch {
        // Already gone.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

export class NewerSchemaError extends Error {
  constructor(readonly unknown: string[]) {
    super(
      `The backup was written by a newer version of Pactly (it has ${unknown.slice(0, 5).join(", ")}, which this code does not know). ` +
        "Restore it with the version that wrote it.",
    );
    this.name = "NewerSchemaError";
  }
}

function columnsByTable(sqlite: Database.Database): Map<string, Set<string>> {
  const tables = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ name: string }>;
  return new Map(
    tables.map(({ name }) => [
      name,
      new Set((sqlite.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).map((c) => c.name)),
    ]),
  );
}

/** Every table and column in the file at `path` that this code's own
 * migrated schema does not have. Empty for a backup from this version or
 * an older one (older ones are upgraded by the migrations on restore). */
export function unknownSchemaObjects(path: string): string[] {
  const expected = openDatabase(":memory:");
  const actual = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const known = columnsByTable(expected.sqlite);
    const unknown: string[] = [];
    for (const [table, columns] of columnsByTable(actual)) {
      const knownColumns = known.get(table);
      if (!knownColumns) {
        unknown.push(`table ${table}`);
        continue;
      }
      for (const column of columns) if (!knownColumns.has(column)) unknown.push(`column ${table}.${column}`);
    }
    return unknown;
  } finally {
    actual.close();
    closeDatabase(expected);
  }
}

export interface RestoreResult {
  /** Where the replaced live file was kept, or `null` if there was none. */
  previousPath: string | null;
}

/**
 * Replaces the database at `livePath` with the backup at `backupPath`,
 * after proving the backup is worth restoring:
 *
 * 1. no running server holds the live file ({@link DatabaseInUseError});
 * 2. the backup passes a full integrity check ({@link IntegrityCheckError});
 * 3. its schema is this version's or an older one ({@link NewerSchemaError});
 *    an older one is migrated forward on a working copy first.
 *
 * Only then is the working copy renamed over the live file. The file it
 * replaces is kept beside it as `<name>.before-restore-<time>`, not deleted.
 * Any failure leaves the live file exactly as it was.
 */
export function restoreDatabase(backupPath: string, livePath: string, now: Date = new Date()): RestoreResult {
  const holder = findServerHoldingDatabase(livePath);
  if (holder !== null) throw new DatabaseInUseError(livePath, holder);
  if (!existsSync(backupPath)) throw new Error(`No backup at ${backupPath}`);

  checkFileIntegrity(backupPath, { full: true });
  const unknown = unknownSchemaObjects(backupPath);
  if (unknown.length > 0) throw new NewerSchemaError(unknown);

  mkdirSync(dirname(livePath), { recursive: true });
  const working = join(dirname(livePath), `.${basename(livePath)}.restoring-${process.pid}`);
  try {
    copyFileSync(backupPath, working);
    // Migrates an older backup forward; folds any WAL content in on close.
    closeDatabase(openDatabase(working));
    checkFileIntegrity(working);

    let previousPath: string | null = null;
    if (existsSync(livePath)) {
      previousPath = `${livePath}.before-restore-${now.toISOString().replace(/[-:.]/g, "")}`;
      renameSync(livePath, previousPath);
    }
    // The old file's log travels with it: after a crash its `-wal` can hold
    // committed data, and left in place it would be replayed into the
    // restored file.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (!existsSync(`${livePath}${suffix}`)) continue;
      if (previousPath) renameSync(`${livePath}${suffix}`, `${previousPath}${suffix}`);
      else rmSync(`${livePath}${suffix}`, { force: true });
    }
    renameSync(working, livePath);
    return { previousPath };
  } finally {
    removeQuietly(working);
  }
}
