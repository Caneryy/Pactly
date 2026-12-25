import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
// Points at a file that does not exist, so a developer's real root .env is never loaded.
const noEnvFile = join(mkdtempSync(join(tmpdir(), "pactly-config-")), "absent.env");

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolvePort(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

function baseEnv(port: number): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    PACTLY_ENV_FILE: noEnvFile,
    BACKEND_PORT: String(port),
    STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
    ANCHOR_HOME_DOMAIN: "tr-mock-anchor.fly.dev",
    PACTLY_HOME_DOMAIN: "pactly.test",
    PACTLY_AUTH_SIGNING_SECRET: "test-signing-secret-not-for-production-use",
    ESCROW_CONTRACT_ID: "",
    PACTLY_ADMIN_WALLETS: "",
    TRUSTLESS_WORK_API_URL: "",
    TRUSTLESS_WORK_API_KEY: "",
    TRUSTLESS_WORK_PLATFORM_ID: "",
    TRUSTLESS_WORK_PLATFORM_ADDRESS: "",
    DATABASE_PATH: "./data/pactly.db",
  };
}

function startBackend(env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, ["--import", "tsx", entry], { env, stdio: ["ignore", "pipe", "pipe"] });
}

test("exits 1 and names the variable when a required one is unset", async () => {
  const env = baseEnv(await freePort());
  delete env.SOROBAN_RPC_URL;
  const child = startBackend(env);
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((done) => child.on("exit", done));
  assert.equal(code, 1);
  assert.match(stderr, /SOROBAN_RPC_URL/);
});

test("exits 1 and names the variable when PACTLY_AUTH_SIGNING_SECRET is unset", async () => {
  const env = baseEnv(await freePort());
  delete env.PACTLY_AUTH_SIGNING_SECRET;
  const child = startBackend(env);
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((done) => child.on("exit", done));
  assert.equal(code, 1);
  assert.match(stderr, /PACTLY_AUTH_SIGNING_SECRET/);
});

test("exits 1 and names the length requirement when PACTLY_AUTH_SIGNING_SECRET is too short", async () => {
  const env = baseEnv(await freePort());
  env.PACTLY_AUTH_SIGNING_SECRET = "short-secret"; // 12 chars, under the 32-char floor
  const child = startBackend(env);
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((done) => child.on("exit", done));
  assert.equal(code, 1);
  assert.match(stderr, /PACTLY_AUTH_SIGNING_SECRET/);
  assert.match(stderr, /32/);
});

test("starts and serves /health when declared-but-empty variables are empty", async () => {
  const port = await freePort();
  const child = startBackend(baseEnv(port));
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((done) => child.on("exit", done));
  let timer: NodeJS.Timeout | undefined;
  try {
    const listening = new Promise<void>((done) => {
      let stdout = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.includes("listening")) done();
      });
    });
    const outcome = await Promise.race([
      listening.then(() => "listening" as const),
      exited.then(() => "exited" as const),
      new Promise<"timeout">((done) => {
        timer = setTimeout(() => done("timeout"), 15_000);
      }),
    ]);
    assert.equal(outcome, "listening", `backend did not start; stderr: ${stderr}`);
    const response = await fetch(`http://localhost:${port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  } finally {
    clearTimeout(timer);
    child.kill();
    await exited;
  }
});

/** Loads `config.ts` in its own process and prints the origins it allows. */
async function allowedOrigins(overrides: NodeJS.ProcessEnv): Promise<{ code: number | null; origins: string[]; stderr: string }> {
  const module = new URL("../src/config.ts", import.meta.url).href;
  const script = `const { config } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(config.allowedOrigins));`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...baseEnv(3001), ...overrides },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, origins: code === 0 ? (JSON.parse(stdout) as string[]) : [], stderr };
}

test("allowed origins: local ones only with a localhost passkey host, exact origins only", async () => {
  const local = ["http://localhost:5173", "http://127.0.0.1:5173"];
  const [defaults, deployed, listed, path] = await Promise.all([
    allowedOrigins({}),
    allowedOrigins({ PACTLY_RP_ID: "app.example", PACTLY_RP_ORIGIN: "https://app.example,http://localhost:5173" }),
    allowedOrigins({ PACTLY_RP_ID: "app.example", PACTLY_ALLOWED_ORIGINS: "https://Partner.example/, http://127.0.0.1:5173" }),
    allowedOrigins({ PACTLY_ALLOWED_ORIGINS: "https://app.example/path" }),
  ]);
  assert.deepEqual(defaults.origins, local);
  assert.deepEqual(deployed.origins, ["https://app.example"]);
  assert.deepEqual(listed.origins, ["https://partner.example"]);
  assert.equal(path.code, 1);
  assert.match(path.stderr, /PACTLY_ALLOWED_ORIGINS/);
});
