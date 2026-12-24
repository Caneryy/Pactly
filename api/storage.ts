/**
 * Issue #262: the serverless entry's database persistence, with the storage
 * service injected so it can be tested.
 *
 * Each request works on a private copy of the SQLite file downloaded from
 * an object store, and the copy is uploaded back only when the request
 * changed it -- conditionally, on the stored object still being the
 * version that was downloaded. When another request has uploaded in
 * between, nothing is silently overwritten:
 *
 * - a request that made no external call is replayed against the newer
 *   file (it only touched the database, so running it again is safe);
 * - a request that did call an external service (a submitted transaction,
 *   an anchor deposit) is never run twice -- its database changes are
 *   recorded as a row changeset and merged into the newer file
 *   (`changeset.ts`); a real conflict is reported, not dropped.
 *
 * A short lease keeps writing requests from overlapping in the first
 * place, but it is only an optimisation: if it cannot be taken in time, or
 * the store cannot serve it, the request goes ahead and the conditional
 * upload still keeps it correct.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import diagnosticsChannel from "node:diagnostics_channel";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import Database from "better-sqlite3";

import { applyChangeset, changesetSummary, changesetToJson, diffDatabases, isEmptyChangeset, MergeConflictError, type Changeset } from "./changeset.js";

export { MergeConflictError } from "./changeset.js";

// ---------------------------------------------------------------------------
// The object store
// ---------------------------------------------------------------------------

export interface StoredObject {
  bytes: Uint8Array;
  /** Opaque version (the storage service's entity tag). */
  version: string;
}

/** Write only if the stored object is still `ifVersion`, or only if there
 * is no object yet. */
export type WriteCondition = { ifVersion: string } | { ifAbsent: true };

export interface ObjectStore {
  /** `null` when there is no object at `key`. */
  get(key: string): Promise<StoredObject | null>;
  /** Throws {@link PreconditionFailedError} when `condition` does not hold. */
  put(key: string, bytes: Uint8Array, condition: WriteCondition): Promise<{ version: string }>;
}

export class PreconditionFailedError extends Error {
  constructor(key: string) {
    super(`${key} changed since it was read`);
    this.name = "PreconditionFailedError";
  }
}

function conditionFor(version: string | null): WriteCondition {
  return version === null ? { ifAbsent: true } : { ifVersion: version };
}

// ---------------------------------------------------------------------------
// Restore and persist
// ---------------------------------------------------------------------------

export class CorruptSnapshotError extends Error {
  constructor(reason: string) {
    super(`The stored database is not a valid SQLite file: ${reason}`);
    this.name = "CorruptSnapshotError";
  }
}

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

/** Cheap structural checks on the raw bytes, before anything opens them: a
 * truncated upload fails the size check even when its header survived. */
function checkSqliteBytes(bytes: Uint8Array): void {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 100 || !buffer.subarray(0, 16).equals(SQLITE_HEADER)) {
    throw new CorruptSnapshotError("missing SQLite header");
  }
  const rawPageSize = buffer.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) {
    throw new CorruptSnapshotError(`invalid page size ${rawPageSize}`);
  }
  if (buffer.length % pageSize !== 0) {
    throw new CorruptSnapshotError(`size ${buffer.length} is not a whole number of ${pageSize}-byte pages`);
  }
  // The in-header page count is valid when its "version-valid-for" number
  // matches the change counter (SQLite file format, offsets 24/28/92).
  if (buffer.readUInt32BE(92) === buffer.readUInt32BE(24)) {
    const pages = buffer.readUInt32BE(28);
    if (pages * pageSize !== buffer.length) {
      throw new CorruptSnapshotError(`header names ${pages} pages but the file holds ${buffer.length / pageSize}`);
    }
  }
}

function quickCheck(path: string): void {
  let db: Database.Database | undefined;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    const result = db.pragma("quick_check", { simple: true });
    if (result !== "ok") throw new CorruptSnapshotError(`integrity check reported ${String(result)}`);
  } catch (error) {
    if (error instanceof CorruptSnapshotError) throw error;
    throw new CorruptSnapshotError((error as Error).message);
  } finally {
    db?.close();
  }
}

/**
 * Downloads the database at `key` into `path` and returns the version it
 * was downloaded at, or `null` when there is no stored database yet (first
 * deployment: `path` is left absent, so opening it starts a new one).
 * Throws {@link CorruptSnapshotError} for a file that is truncated or not a
 * database -- the caller must not go on to upload over it.
 */
export async function restoreSnapshot(store: ObjectStore, key: string, path: string): Promise<{ version: string | null }> {
  const stored = await store.get(key);
  if (!stored) return { version: null };
  checkSqliteBytes(stored.bytes);
  await writeFile(path, stored.bytes);
  quickCheck(path);
  return { version: stored.version };
}

/** Uploads `path` to `key` on condition the stored object is still
 * `baseVersion` (`null`: still absent). Throws
 * {@link PreconditionFailedError} when another request uploaded first. */
export async function persistSnapshot(
  store: ObjectStore,
  key: string,
  path: string,
  baseVersion: string | null,
): Promise<{ version: string }> {
  return store.put(key, await readFile(path), conditionFor(baseVersion));
}

/** Content digest of the database file: a request changed the database
 * exactly when this differs before and after it, whatever its path or
 * method. */
export async function fileDigest(path: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// External calls
// ---------------------------------------------------------------------------

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const externalCallContext = new AsyncLocalStorage<{ unsafe: string[] }>();
let subscribed = false;

/** Node publishes every outgoing request on these channels -- `http.request`
 * (axios, which the Stellar SDK uses) and the built-in `fetch` (undici) --
 * synchronously in the caller's async context, so each one is attributed
 * to the request that made it even when several run in one instance. */
function subscribeToOutgoingRequests(): void {
  if (subscribed) return;
  subscribed = true;
  diagnosticsChannel.subscribe("http.client.request.start", (message) => {
    const context = externalCallContext.getStore();
    const request = (message as { request?: { method?: string; host?: string; path?: string } }).request;
    if (context && request && !SAFE_METHODS.has((request.method ?? "GET").toUpperCase())) {
      context.unsafe.push(`${request.method} ${request.host ?? ""}${request.path ?? ""}`);
    }
  });
  diagnosticsChannel.subscribe("undici:request:create", (message) => {
    const context = externalCallContext.getStore();
    const request = (message as { request?: { method?: string; origin?: string; path?: string } }).request;
    if (context && request && !SAFE_METHODS.has((request.method ?? "GET").toUpperCase())) {
      context.unsafe.push(`${request.method} ${request.origin ?? ""}${request.path ?? ""}`);
    }
  });
}

/** Runs `fn` and lists every outgoing request it made that can change
 * something elsewhere (any method but GET/HEAD/OPTIONS). A request with
 * none can be replayed safely; one with any must never be run twice. */
export async function trackExternalCalls<T>(fn: () => Promise<T>): Promise<{ result: T; unsafeCalls: string[] }> {
  subscribeToOutgoingRequests();
  const context = { unsafe: [] as string[] };
  const result = await externalCallContext.run(context, fn);
  return { result, unsafeCalls: context.unsafe };
}

// ---------------------------------------------------------------------------
// Lease
// ---------------------------------------------------------------------------

export interface LeaseOptions {
  /** How long a lease lasts if its holder never releases it (a crashed or
   * timed-out function): the next writer takes over after this. */
  ttlMs?: number;
  /** How long to wait for someone else's lease before going ahead anyway. */
  maxWaitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Lease {
  release(): Promise<void>;
}

interface LeaseRecord {
  holder: string;
  expiresAt: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Takes the lease at `key` for `holder`, waiting up to `maxWaitMs` for a
 * live lease held by someone else. Returns `null` -- go ahead without it --
 * when the wait runs out or the store fails: the lease only reduces how
 * often writers overlap, the conditional upload is what keeps them correct,
 * so it must never be the thing that takes the app down.
 */
export async function acquireLease(store: ObjectStore, key: string, holder: string, options: LeaseOptions = {}): Promise<Lease | null> {
  const ttlMs = options.ttlMs ?? 15_000;
  const maxWaitMs = options.maxWaitMs ?? 3_000;
  const pollMs = options.pollMs ?? 150;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const giveUpAt = now() + maxWaitMs;
  try {
    for (;;) {
      const current = await store.get(key);
      const record = current ? (JSON.parse(Buffer.from(current.bytes).toString("utf8")) as LeaseRecord) : null;
      if (!record || record.expiresAt <= now() || record.holder === holder) {
        const mine: LeaseRecord = { holder, expiresAt: now() + ttlMs };
        try {
          let { version } = await store.put(key, Buffer.from(JSON.stringify(mine)), conditionFor(current?.version ?? null));
          return {
            async release() {
              try {
                ({ version } = await store.put(key, Buffer.from(JSON.stringify({ holder, expiresAt: 0 })), { ifVersion: version }));
              } catch {
                // Taken over after expiry, or the store is down: it expires on its own.
              }
            },
          };
        } catch (error) {
          if (!(error instanceof PreconditionFailedError)) throw error;
          // Someone else took it between our read and write: look again.
        }
      }
      if (now() >= giveUpAt) return null;
      await sleep(pollMs);
    }
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Running a request against the stored database
// ---------------------------------------------------------------------------

/** The request's changes could not be saved; the client must be told it
 * failed rather than shown its success. */
export class StateNotSavedError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "StateNotSavedError";
  }
}

export type PersistOutcome =
  /** The request changed nothing: no upload. */
  | "unchanged"
  /** Uploaded the request's own copy. */
  | "persisted"
  /** A non-replayable request whose changes were merged into a newer copy. */
  | "merged";

export interface PersistedRun<T> {
  result: T;
  outcome: PersistOutcome;
  /** How many times the request ran (1 unless it was replayed). */
  attempts: number;
  /** Non-GET outgoing calls the final run made. */
  unsafeCalls: string[];
}

export interface RunPersistedOptions<T> {
  store: ObjectStore;
  /** Where the database lives in `store`; the lease and recorded outcomes
   * sit next to it. */
  key: string;
  /** A private, existing directory for this request's working copies. */
  workDir: string;
  /** Migrates (and on first deployment seeds) the database at `path`.
   * Changes it makes are saved on their own, ahead of the request, so a
   * read-only request still never uploads. */
  setup?: (path: string) => Promise<void>;
  /** Serves the request against the database at `path`, closing it before
   * returning. May run more than once (see the module comment). */
  execute: (path: string, attempt: number) => Promise<T>;
  /** Whether to take the lease (pass `true` for requests likely to write). */
  lease?: boolean;
  leaseOptions?: LeaseOptions;
  /** Runs of the request at most (default 4). */
  maxAttempts?: number;
  /** Epoch ms after which no new run or merge is started (the function's
   * own time limit, less a margin to answer the client). */
  deadline?: number;
  requestId?: string;
  /** Who/what the request was, for the recorded outcome. */
  describe?: string;
  now?: () => number;
  log?: (message: string) => void;
}

function outcomeKey(key: string, requestId: string): string {
  return `${key}.outcomes/${requestId}.json`;
}

async function recordOutcome(
  store: ObjectStore,
  key: string,
  record: { requestId: string; describe: string; status: string; unsafeCalls: string[]; changeset: Changeset; detail?: string },
  version: string | null,
): Promise<string | null> {
  const body = `{"requestId":${JSON.stringify(record.requestId)},"describe":${JSON.stringify(record.describe)},` +
    `"status":${JSON.stringify(record.status)},"unsafeCalls":${JSON.stringify(record.unsafeCalls)},` +
    `"detail":${JSON.stringify(record.detail ?? null)},"recordedAt":${Date.now()},"changeset":${changesetToJson(record.changeset)}}`;
  return (await store.put(outcomeKey(key, record.requestId), Buffer.from(body), conditionFor(version))).version;
}

/**
 * Runs one request against the stored database and saves what it changed.
 * Resolves once the changes are stored (or there were none); throws
 * {@link StateNotSavedError} when they could not be, and
 * {@link CorruptSnapshotError} when the stored file is unreadable -- in
 * either case the caller answers with an error, never the request's own
 * response.
 */
export async function runPersisted<T>(options: RunPersistedOptions<T>): Promise<PersistedRun<T>> {
  const { store, key, workDir } = options;
  const maxAttempts = options.maxAttempts ?? 4;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.error(message));
  const requestId = options.requestId ?? randomUUID();
  const describe = options.describe ?? "request";
  const pastDeadline = () => options.deadline !== undefined && now() >= options.deadline;

  const lease = options.lease ? await acquireLease(store, `${key}.lease`, requestId, options.leaseOptions) : null;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (pastDeadline()) {
        throw new StateNotSavedError(`Ran out of time after ${attempt - 1} attempt(s) to save the request's changes`, true);
      }
      const path = join(workDir, `attempt-${attempt}.sqlite`);
      const basePath = `${path}.base`;
      let { version } = await restoreSnapshot(store, key, path);

      if (options.setup) {
        const downloaded = await fileDigest(path);
        await options.setup(path);
        if ((await fileDigest(path)) !== downloaded) {
          try {
            ({ version } = await persistSnapshot(store, key, path, version));
          } catch (error) {
            if (error instanceof PreconditionFailedError) continue; // someone else set it up first
            throw new StateNotSavedError(`Could not store the migrated database: ${(error as Error).message}`, true);
          }
        }
      }
      await copyFile(path, basePath);
      const before = await fileDigest(path);

      const { result, unsafeCalls } = await trackExternalCalls(() => options.execute(path, attempt));

      if ((await fileDigest(path)) === before) {
        return { result, outcome: "unchanged", attempts: attempt, unsafeCalls };
      }

      try {
        await persistSnapshot(store, key, path, version);
        return { result, outcome: "persisted", attempts: attempt, unsafeCalls };
      } catch (error) {
        const conflict = error instanceof PreconditionFailedError;
        if (unsafeCalls.length === 0) {
          if (!conflict) throw new StateNotSavedError(`Could not store the request's changes: ${(error as Error).message}`, true);
          log(`[storage] ${describe}: stored database changed during attempt ${attempt}; replaying`);
          await rm(path, { force: true });
          await rm(basePath, { force: true });
          continue;
        }
        // Already called an external service: never run it again.
        const changeset = diffDatabases(basePath, path);
        log(
          `[storage] ${describe}: ${conflict ? "stored database changed" : `upload failed (${(error as Error).message})`} ` +
            `after external call(s) ${unsafeCalls.join(", ")}; merging its recorded changes instead of replaying`,
        );
        await mergeRecordedChanges({ ...options, requestId, describe, maxAttempts, log, pastDeadline }, changeset, unsafeCalls);
        return { result, outcome: "merged", attempts: attempt, unsafeCalls };
      }
    }
    throw new StateNotSavedError(`The stored database kept changing; gave up after ${maxAttempts} attempts`, true);
  } finally {
    await lease?.release();
  }
}

/**
 * Records `changeset` as this request's outcome next to the database, then
 * merges it into the newest stored copy (retrying while other writers keep
 * winning the upload). The record is written first, so a function that
 * times out half-way still leaves the changes behind to be applied by hand;
 * it is marked `applied` or `conflict` once that is known.
 */
async function mergeRecordedChanges<T>(
  options: RunPersistedOptions<T> & { requestId: string; describe: string; maxAttempts: number; log: (m: string) => void; pastDeadline: () => boolean },
  changeset: Changeset,
  unsafeCalls: string[],
): Promise<void> {
  const { store, key, workDir, requestId, describe, log } = options;
  const record = { requestId, describe, unsafeCalls, changeset };
  let recordVersion: string | null = null;
  const mark = async (status: string, detail?: string) => {
    try {
      recordVersion = await recordOutcome(store, key, { ...record, status, ...(detail ? { detail } : {}) }, recordVersion);
    } catch (error) {
      // The store itself may be what failed: the log keeps the changes.
      // Table names and row counts only: the rows can hold sessions, tokens,
      // emails and bank details, which never belong in a log line.
      log(`[storage] ${describe}: could not record outcome (${(error as Error).message}): ${changesetSummary(changeset)}`);
    }
  };
  if (isEmptyChangeset(changeset)) return;
  await mark("pending");

  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    if (options.pastDeadline()) break;
    const path = join(workDir, `merge-${attempt}.sqlite`);
    let version: string | null;
    try {
      ({ version } = await restoreSnapshot(store, key, path));
    } catch (error) {
      await mark("failed", (error as Error).message);
      throw new StateNotSavedError(`Could not read the stored database to merge into: ${(error as Error).message}`, false);
    }
    if (options.setup) await options.setup(path);
    try {
      applyChangeset(path, changeset);
    } catch (error) {
      if (error instanceof MergeConflictError) {
        await mark("conflict", error.message);
        throw new StateNotSavedError(error.message, false);
      }
      throw error;
    }
    try {
      await persistSnapshot(store, key, path, version);
      await mark("applied");
      return;
    } catch (error) {
      if (!(error instanceof PreconditionFailedError)) {
        await mark("failed", (error as Error).message);
        throw new StateNotSavedError(`Could not store the request's changes: ${(error as Error).message}`, false);
      }
    }
  }
  await mark("failed", "ran out of attempts");
  throw new StateNotSavedError("Could not merge the request's changes before giving up; they are recorded for recovery", false);
}
