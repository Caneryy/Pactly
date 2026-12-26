/**
 * Issue #331: the ordered stop of the long-running process. `boot.ts` wires
 * the real pieces in; everything here is injected so the order, the timeout
 * and the "only once" rule can be tested without a process or a port.
 *
 * 1. New requests are refused (503), while the listener stays open so a
 *    load balancer polling `/health` can see why.
 * 2. The runner's timers stop and any running tick is waited for.
 * 3. The HTTP listener closes, which waits for requests already in flight.
 * 4. The SQLite connection closes, now that nothing can still be using it.
 *
 * Steps 2 and 3 share one deadline. Past it the remaining connections are
 * cut, the database is still closed, and the result says it timed out.
 */
import type { RunnerHandle } from "./runner.js";

/** Under the 10 s many process managers allow before they send SIGKILL. */
export const SHUTDOWN_TIMEOUT_MS = 8_000;

/** The part of `node:http`'s server this needs. */
export interface ClosableServer {
  close(callback: (error?: Error) => void): unknown;
  closeAllConnections?(): void;
}

export interface ShutdownResult {
  /** A tick or a request was still running at the deadline. */
  timedOut: boolean;
}

export interface ShutdownOptions {
  server?: ClosableServer;
  timeoutMs?: number;
}

export interface ShutdownDeps {
  runner: RunnerHandle;
  /** Called first: from here on the app answers 503. */
  refuseRequests: () => void;
  closeDatabase: () => void;
  log?: (message: string) => void;
}

export type Shutdown = (options?: ShutdownOptions) => Promise<ShutdownResult>;

function closeServer(server: ClosableServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      // Already closed is the state this wants, not a failure.
      if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
  });
}

/** The returned function runs the sequence once: every later call gets the
 * first call's promise. */
export function createShutdown(deps: ShutdownDeps): Shutdown {
  const log = deps.log ?? ((message: string) => console.log(message));
  let started: Promise<ShutdownResult> | undefined;

  async function run({ server, timeoutMs = SHUTDOWN_TIMEOUT_MS }: ShutdownOptions): Promise<ShutdownResult> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    let timedOut = false;
    const stage = async (work: Promise<void>, done: string, late: string): Promise<void> => {
      const outcome = await Promise.race([work.then(() => "done" as const), deadline]);
      if (outcome === "timeout") timedOut = true;
      log(`[shutdown] ${outcome === "timeout" ? late : done}`);
    };

    log("[runner] stopping; see docs/runbooks/workers.md before manual recovery");
    log("[shutdown] refusing new requests");
    deps.refuseRequests();
    try {
      await stage(deps.runner.stop(), "background jobs stopped", "a background job was still running at the deadline");
      if (server) {
        const closing = closeServer(server);
        await stage(closing, "HTTP listener closed", "requests were still open at the deadline; closing them");
        if (timedOut) server.closeAllConnections?.();
      }
    } finally {
      clearTimeout(timer);
      deps.closeDatabase();
      log("[shutdown] database closed");
    }
    return { timedOut };
  }

  return (options = {}) => (started ??= run(options));
}
