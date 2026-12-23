import { serve } from "@hono/node-server";

import { boot } from "./boot.js";
import { config } from "./config.js";
import { logger } from "./observability/logger.js";

const { app } = await boot();

serve({ fetch: app.fetch, port: config.backendPort }, (info) => {
  logger.info("[backend] listening", { port: info.port });
});
