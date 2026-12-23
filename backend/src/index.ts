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

// Issue #263: stop taking requests, then checkpoint the write-ahead log
// and release the database lock before exiting.
let stopping = false;
function stop(signal: NodeJS.Signals): void {
  if (stopping) return;
  stopping = true;
  console.log(`[backend] ${signal} received, shutting down`);
  const exit = () => {
    void booted.shutdown().finally(() => process.exit(0));
  };
  server.close(exit);
  // Open keep-alive connections must not hold the shutdown up forever.
  setTimeout(exit, 5_000).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
