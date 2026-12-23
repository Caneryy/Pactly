/**
 * Trustless Work circuit breaker. State lives in the database so the
 * serverless entry, which starts a new process per request, shares it.
 * Tests inject an in-memory store and a clock.
 */
import { config } from "../../config.js";
import type { Db } from "../../db/client.js";
import {
  claimCircuitProbe,
  loadCircuitRecord,
  recordReconcileCompleted,
  saveCircuitRecord,
  type CircuitRecord,
} from "../../db/trustlessWorkCircuit.js";
import { EscrowCircuitOpenError } from "./errors.js";

export interface CircuitClock {
  now: () => number;
}

export interface CircuitStore {
  load: () => Promise<CircuitRecord>;
  save: (record: CircuitRecord) => Promise<void>;
  claimProbe: () => Promise<boolean>;
  recordReconcile: (atMs: number) => Promise<void>;
}

export interface CircuitRuntime {
  store: CircuitStore;
  clock: CircuitClock;
  failureThreshold: number;
  openMs: number;
  timeoutMs: number;
  readRetries: number;
  retryDelayMs: number;
  log: (message: string) => void;
}

const CLOSED: CircuitRecord = {
  state: "closed",
  consecutiveFailures: 0,
  openedAtMs: null,
  probeInFlight: false,
  lastReconcileAtMs: null,
};

function createMemoryStore(): CircuitStore {
  let record: CircuitRecord = { ...CLOSED };
  return {
    async load() {
      return { ...record };
    },
    async save(next) {
      record = { ...next };
    },
    async claimProbe() {
      if (record.state !== "half-open" || record.probeInFlight) return false;
      record = { ...record, probeInFlight: true };
      return true;
    },
    async recordReconcile(atMs) {
      record = { ...record, lastReconcileAtMs: atMs };
    },
  };
}

function createDbStore(db: Db, log: (message: string) => void): CircuitStore {
  return {
    load: () => loadCircuitRecord(db, log),
    save: (record) => saveCircuitRecord(db, record),
    claimProbe: () => claimCircuitProbe(db),
    recordReconcile: (atMs) => recordReconcileCompleted(db, atMs),
  };
}

function defaultLog(message: string): void {
  console.error(message);
}

let runtime: CircuitRuntime = {
  store: createMemoryStore(),
  clock: { now: () => Date.now() },
  failureThreshold: config.trustlessWorkBreakerThreshold,
  openMs: config.trustlessWorkBreakerOpenMs,
  timeoutMs: config.trustlessWorkTimeoutMs,
  readRetries: config.trustlessWorkReadRetries,
  retryDelayMs: 25,
  log: defaultLog,
};

/** Last state that was logged, so a transition is written once. */
let lastLoggedState: CircuitRecord["state"] | undefined;

export function configureTrustlessWorkCircuit(overrides: Partial<CircuitRuntime> & { db?: Db } = {}): void {
  const log = overrides.log ?? runtime.log;
  runtime = {
    store: overrides.db ? createDbStore(overrides.db, log) : (overrides.store ?? runtime.store),
    clock: overrides.clock ?? runtime.clock,
    failureThreshold: overrides.failureThreshold ?? runtime.failureThreshold,
    openMs: overrides.openMs ?? runtime.openMs,
    timeoutMs: overrides.timeoutMs ?? runtime.timeoutMs,
    readRetries: overrides.readRetries ?? runtime.readRetries,
    retryDelayMs: overrides.retryDelayMs ?? runtime.retryDelayMs,
    log,
  };
}

export function bindTrustlessWorkCircuit(db: Db): void {
  configureTrustlessWorkCircuit({ db, log: defaultLog });
}

export function resetTrustlessWorkCircuit(): void {
  runtime = {
    store: createMemoryStore(),
    clock: { now: () => Date.now() },
    failureThreshold: config.trustlessWorkBreakerThreshold,
    openMs: config.trustlessWorkBreakerOpenMs,
    timeoutMs: config.trustlessWorkTimeoutMs,
    readRetries: config.trustlessWorkReadRetries,
    retryDelayMs: 25,
    log: defaultLog,
  };
  lastLoggedState = undefined;
}

export function getTrustlessWorkCircuitRuntime(): CircuitRuntime {
  return runtime;
}

function logTransition(from: CircuitRecord["state"], to: CircuitRecord["state"]): void {
  if (from === to) return;
  if (lastLoggedState === to) return;
  lastLoggedState = to;
  runtime.log(`[trustless-work-circuit] ${from} -> ${to}`);
}

function retryAfterSeconds(record: CircuitRecord, now: number): number {
  if (record.openedAtMs === null) return Math.max(1, Math.ceil(runtime.openMs / 1000));
  const remainingMs = record.openedAtMs + runtime.openMs - now;
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

async function persist(record: CircuitRecord, previous: CircuitRecord["state"]): Promise<void> {
  await runtime.store.save(record);
  logTransition(previous, record.state);
}

/**
 * Admits or refuses a call. While open, every call fails fast until the
 * cool-down elapses. Then the breaker moves to half-open and admits one
 * probe; concurrent callers fail fast until that probe finishes.
 */
export async function admitTrustlessWorkCall(): Promise<void> {
  const now = runtime.clock.now();
  const record = await runtime.store.load();

  if (record.state === "closed") return;

  if (record.state === "open") {
    if (record.openedAtMs !== null && now - record.openedAtMs >= runtime.openMs) {
      // `openedAtMs` restarts with the probe, so a probe that never reports
      // back can be told apart from one still running.
      const halfOpen: CircuitRecord = { ...record, state: "half-open", probeInFlight: false, openedAtMs: now };
      await persist(halfOpen, "open");
      const claimed = await runtime.store.claimProbe();
      if (!claimed) {
        throw new EscrowCircuitOpenError(retryAfterSeconds(halfOpen, now));
      }
      return;
    }
    throw new EscrowCircuitOpenError(retryAfterSeconds(record, now));
  }

  // half-open: only the probe may proceed. A probe that never reported back
  // (a crash, a lost timeout) is given up once it has outlived its own
  // timeout budget plus one more cool-down.
  const probeBudgetMs = runtime.timeoutMs * (runtime.readRetries + 1) + runtime.retryDelayMs * runtime.readRetries;
  if (record.probeInFlight && record.openedAtMs !== null && now - record.openedAtMs >= runtime.openMs + probeBudgetMs) {
    await runtime.store.save({ ...record, probeInFlight: false });
  }
  const claimed = await runtime.store.claimProbe();
  if (!claimed) {
    throw new EscrowCircuitOpenError(retryAfterSeconds(record, now));
  }
}

export async function recordTrustlessWorkSuccess(): Promise<void> {
  const record = await runtime.store.load();
  if (record.state === "closed" && record.consecutiveFailures === 0 && !record.probeInFlight) return;
  await persist(
    { ...record, state: "closed", consecutiveFailures: 0, openedAtMs: null, probeInFlight: false },
    record.state,
  );
}

/**
 * Records an availability failure (timeout, network, 5xx). A 401 is not
 * passed here -- see `recordTrustlessWorkAuthFailure`.
 */
export async function recordTrustlessWorkFailure(): Promise<void> {
  const now = runtime.clock.now();
  const record = await runtime.store.load();
  if (record.state === "half-open") {
    await persist(
      { ...record, state: "open", openedAtMs: now, probeInFlight: false, consecutiveFailures: record.consecutiveFailures + 1 },
      "half-open",
    );
    return;
  }
  const failures = record.consecutiveFailures + 1;
  if (failures >= runtime.failureThreshold) {
    await persist(
      { ...record, state: "open", consecutiveFailures: failures, openedAtMs: now, probeInFlight: false },
      record.state,
    );
    return;
  }
  await runtime.store.save({ ...record, consecutiveFailures: failures, probeInFlight: false });
}

/** A 401 is a credential problem, not an outage: it never opens the breaker. */
export async function recordTrustlessWorkAuthFailure(): Promise<void> {
  const record = await runtime.store.load();
  if (record.probeInFlight) {
    await runtime.store.save({ ...record, probeInFlight: false });
  }
}

/** True while the breaker is open and the cool-down has not elapsed.
 * Half-open is not blocking: one probe is allowed through. */
export async function isTrustlessWorkCircuitBlocking(): Promise<boolean> {
  const record = await runtime.store.load();
  if (record.state !== "open") return false;
  const now = runtime.clock.now();
  if (record.openedAtMs !== null && now - record.openedAtMs >= runtime.openMs) return false;
  return true;
}

/** True when booking reads should be marked stale: open or half-open. */
export async function isTrustlessWorkUnavailable(): Promise<boolean> {
  const record = await runtime.store.load();
  return record.state === "open" || record.state === "half-open";
}

export async function trustlessWorkRetryAfterSeconds(): Promise<number> {
  const record = await runtime.store.load();
  return retryAfterSeconds(record, runtime.clock.now());
}

export async function readLastReconcileAtMs(): Promise<number | null> {
  const record = await runtime.store.load();
  return record.lastReconcileAtMs;
}

export async function markReconcileCompleted(atMs: number = runtime.clock.now()): Promise<void> {
  await runtime.store.recordReconcile(atMs);
}
