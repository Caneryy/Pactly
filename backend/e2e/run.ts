/**
 * `npm run e2e`: builds the escrow contract, deploys it to a throwaway local
 * network and runs the tests in this folder against it.
 *
 * Without a container runtime it says so and exits 0. With `--require`, as in
 * CI, that is a failure instead.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { deployFixture, NETWORK_PASSPHRASE } from "./deploy.js";
import { findContainerRuntime, startLocalNetwork } from "./network.js";

const here = fileURLToPath(new URL("./", import.meta.url));
const contractDir = join(here, "../../contracts/escrow");
const wasmPath = join(contractDir, "target/wasm32v1-none/release/pactly_escrow.wasm");

const runtime = findContainerRuntime();
if (!runtime) {
  console.log("[e2e] SKIPPED: no running container runtime was found. Start Docker or Podman to run the end-to-end tests.");
  process.exit(process.argv.includes("--require") ? 1 : 0);
}

// Always through cargo, which rebuilds only when the source has changed: the
// deployed contract can never be older than the source.
console.log("[e2e] building the escrow contract");
const build = spawnSync("cargo", ["build", "--locked", "--release", "--target", "wasm32v1-none"], { cwd: contractDir, stdio: "inherit" });
if (build.status !== 0) {
  console.error(`[e2e] the contract did not build${build.error ? `: ${build.error.message}` : ""}`);
  process.exit(1);
}

console.log(`[e2e] starting a local network with ${runtime}`);
const network = await startLocalNetwork(runtime);
process.on("exit", network.stop);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(1));

console.log(`[e2e] deploying to ${network.rpcUrl}`);
const fixture = await deployFixture(network, wasmPath);

const directory = mkdtempSync(join(tmpdir(), "pactly-e2e-"));
const fixturePath = join(directory, "fixture.json");
writeFileSync(fixturePath, JSON.stringify(fixture), { mode: 0o600 });
// The tests go through the real `config.ts`, so the chain client and the event
// worker reach the local network exactly as they would reach a public one.
const envPath = join(directory, "e2e.env");
writeFileSync(
  envPath,
  [
    "BACKEND_PORT=3001",
    `STELLAR_NETWORK_PASSPHRASE="${NETWORK_PASSPHRASE}"`,
    `SOROBAN_RPC_URL=${fixture.rpcUrl}`,
    "ANCHOR_HOME_DOMAIN=anchor.invalid",
    "PACTLY_HOME_DOMAIN=pactly.test",
    "PACTLY_AUTH_SIGNING_SECRET=e2e-signing-secret-not-for-production-use",
    `ESCROW_CONTRACT_ID=${fixture.contractId}`,
    "PACTLY_ADMIN_WALLETS=",
    "TRUSTLESS_WORK_API_URL=",
    "TRUSTLESS_WORK_API_KEY=",
    "TRUSTLESS_WORK_PLATFORM_ID=",
    "TRUSTLESS_WORK_PLATFORM_ADDRESS=",
    `DATABASE_PATH=${join(directory, "e2e.db")}`,
    "",
  ].join("\n"),
);

const files = readdirSync(here).filter((file) => file.endsWith(".test.ts")).map((file) => join(here, file));
const tests = spawn(process.execPath, ["--import", "tsx", "--test", ...files], {
  cwd: join(here, ".."),
  stdio: "inherit",
  env: { ...process.env, PACTLY_ENV_FILE: envPath, PACTLY_E2E_FIXTURE: fixturePath },
});
tests.on("exit", (code) => process.exit(code ?? 1));
