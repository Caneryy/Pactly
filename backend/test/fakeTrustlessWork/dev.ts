/**
 * `npm run dev:fake`: the backend in watch mode, with the escrow adapter and
 * the reconciler pointed at the fake instead of Trustless Work.
 *
 * The fake lives in this process, so it keeps its escrows when the backend
 * restarts on a file change.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { config } from "../../src/config.js";
import { startFakeTrustlessWork } from "./server.js";

const API_KEY = "fake-trustless-work-key";
/** Used only when no platform account is configured. Nobody holds its secret
 * key, so disputes can be opened but not resolved until you set your own. */
const PLACEHOLDER_PLATFORM_ADDRESS = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";

const fake = await startFakeTrustlessWork({ networkPassphrase: config.stellarNetworkPassphrase, apiKey: API_KEY });
console.log(`[fake-trustless-work] listening on ${fake.url}. No real escrow is created and no money moves.`);
if (!config.trustlessWorkPlatformAddress) {
  console.log("[fake-trustless-work] TRUSTLESS_WORK_PLATFORM_ADDRESS is empty: disputes can be opened but not resolved.");
}

// The backend's config never overrides a variable that is already set, so
// these win over whatever `.env` says.
const backend = spawn("tsx", ["watch", "--include", "../.env", "src/index.ts"], {
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  stdio: "inherit",
  env: {
    ...process.env,
    TRUSTLESS_WORK_API_URL: fake.url,
    TRUSTLESS_WORK_API_KEY: API_KEY,
    TRUSTLESS_WORK_PLATFORM_ADDRESS: config.trustlessWorkPlatformAddress || PLACEHOLDER_PLATFORM_ADDRESS,
  },
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => backend.kill(signal));
}
backend.on("exit", (code) => {
  void fake.close().finally(() => process.exit(code ?? 0));
});
