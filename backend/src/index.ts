import { serve } from "@hono/node-server";

import { boot } from "./boot.js";
import { config } from "./config.js";
import { logger } from "./observability/logger.js";
import { DatabaseInUseError } from "./db/maintenance.js";

let booted: Awaited<ReturnType<typeof boot>>;
try {
  booted = await boot();
} catch (error) {
  // A plain, actionable line rather than a stack trace for the two
  // refusals a developer can fix themselves (issue #263).
  if (error instanceof DatabaseInUseError || (error instanceof Error && error.name === "StartupIntegrityError")) {
    console.error(`[backend] ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const server = serve({ fetch: booted.app.fetch, port: config.backendPort }, (info) => {
  logger.info("[backend] listening", { port: info.port });
});

// Issue #331: refuse new requests, stop the jobs, close the listener, then
// checkpoint and close the database and release its lock (`shutdown.ts`).
// A second signal exits at once.
let stopping = false;
function onSignal(signal: NodeJS.Signals): void {
  if (stopping) {
    console.error(`[shutdown] ${signal} received again; exiting now`);
    process.exit(1);
  }
  stopping = true;
  console.log(`[shutdown] ${signal} received`);
  booted.shutdown({ server }).then(
    ({ timedOut }) => process.exit(timedOut ? 1 : 0),
    (error: unknown) => {
      console.error("[shutdown] failed", error);
      process.exit(1);
    },
  );
}

process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);
