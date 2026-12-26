/**
 * `npm run contracts:gate` -- the escrow contract's wasm quality gate.
 *
 * Builds the release wasm twice with the pinned toolchain and path remapping,
 * compares the two SHA-256 digests, prints the size in bytes and the digest,
 * enforces the checked-in size budget, and writes the result to a build report
 * artifact (`contracts/escrow/target/contracts-build-report.txt`).
 *
 * The budget file (`contracts/escrow/wasm-budget.json`) is read-only here: the
 * script never edits it, so a budget update is always a deliberate reviewable
 * change with a one-line reason. After dependencies are fetched the script
 * needs no network access; it uses `--locked` and honours `CARGO_NET_OFFLINE`
 * from the environment (the quality workflow fetches once, then sets it).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// scripts/src/contract-wasm.ts -> scripts/ -> repository root.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const contractDir = resolve(repoRoot, "contracts/escrow");
const manifestPath = resolve(contractDir, "Cargo.toml");
const budgetPath = resolve(contractDir, "wasm-budget.json");
const reportPath = resolve(contractDir, "target/contracts-build-report.txt");
const wasmPath = resolve(contractDir, "target/wasm32v1-none/release/pactly_escrow.wasm");
const WASM_TARGET = "wasm32v1-none";

export interface WasmBudget {
  maxBytes: number;
  toleranceBytes: number;
  reason: string;
}

export interface BudgetEvaluation {
  ok: boolean;
  allowedBytes: number;
  overBy: number;
}

/** Parses and validates the checked-in budget file. */
export function parseBudget(text: string): WasmBudget {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`contracts/escrow/wasm-budget.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("contracts/escrow/wasm-budget.json must be a JSON object");
  }
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.maxBytes !== "number" || !Number.isInteger(raw.maxBytes) || raw.maxBytes <= 0) {
    throw new Error("contracts/escrow/wasm-budget.json maxBytes must be a positive integer");
  }
  if (
    typeof raw.toleranceBytes !== "number" ||
    !Number.isInteger(raw.toleranceBytes) ||
    raw.toleranceBytes < 0
  ) {
    throw new Error("contracts/escrow/wasm-budget.json toleranceBytes must be a non-negative integer");
  }
  if (typeof raw.reason !== "string" || raw.reason.trim() === "") {
    throw new Error("contracts/escrow/wasm-budget.json must include a one-line reason for the budget");
  }
  return {
    maxBytes: raw.maxBytes,
    toleranceBytes: raw.toleranceBytes,
    reason: raw.reason.trim(),
  };
}

/** Compares a wasm size against `budget.maxBytes + budget.toleranceBytes`. */
export function evaluateBudget(bytes: number, budget: WasmBudget): BudgetEvaluation {
  const allowedBytes = budget.maxBytes + budget.toleranceBytes;
  return {
    ok: bytes <= allowedBytes,
    allowedBytes,
    overBy: Math.max(0, bytes - allowedBytes),
  };
}

/** SHA-256 of a file's bytes, lower-case hex. */
export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function commandVersion(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error || result.status !== 0) return "unavailable";
  return result.stdout.trim().split("\n")[0] ?? "unavailable";
}

function pinnedToolchainChannel(): string {
  const toolchainPath = resolve(repoRoot, "rust-toolchain.toml");
  if (!existsSync(toolchainPath)) return "rust-toolchain.toml missing";
  const match = /^\s*channel\s*=\s*"([^"]+)"/m.exec(readFileSync(toolchainPath, "utf8"));
  return match?.[1] ?? "unknown";
}

function assertCargoAndTarget(): void {
  const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
  if (cargo.error) {
    throw new Error(
      "cargo not found on PATH. Install Rust from https://rustup.rs (the toolchain is pinned in rust-toolchain.toml) and try again.",
    );
  }

  const rustup = spawnSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" });
  if (!rustup.error && rustup.status === 0) {
    const installed = rustup.stdout.split(/\s+/).filter(Boolean);
    if (!installed.includes(WASM_TARGET)) {
      throw new Error(
        `The Rust wasm target ${WASM_TARGET} is not installed. Run \`rustup target add ${WASM_TARGET}\` (the toolchain is pinned in rust-toolchain.toml) and try again.`,
      );
    }
  }
}

function buildOnce(): void {
  const existingFlags = process.env.RUSTFLAGS?.trim() ?? "";
  const remap = [
    `--remap-path-prefix=${repoRoot}=/pactly`,
    `--remap-path-prefix=${contractDir}=/pactly/contracts/escrow`,
    `--remap-path-prefix=${homedir()}=/home/builder`,
  ].join(" ");
  const rustflags = existingFlags ? `${existingFlags} ${remap}` : remap;

  const result = spawnSync(
    "cargo",
    [
      "build",
      "--manifest-path",
      manifestPath,
      "--target",
      WASM_TARGET,
      "--release",
      "--locked",
    ],
    {
      cwd: contractDir,
      env: {
        ...process.env,
        RUSTFLAGS: rustflags,
        SOURCE_DATE_EPOCH: "0",
        CARGO_INCREMENTAL: "0",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error) {
    throw new Error(`cargo build could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const output = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(
      `cargo build failed (exit ${result.status}). Make sure the wasm target is installed with \`rustup target add ${WASM_TARGET}\`.\n${output}`,
    );
  }
  if (!existsSync(wasmPath)) {
    throw new Error(`cargo build finished but the expected artifact is missing: ${wasmPath}`);
  }
}

function cleanOwnArtifact(): void {
  // Remove only this crate's release artifacts so dependencies stay cached and
  // the second build is a real rebuild of the contract, not a no-op.
  const result = spawnSync(
    "cargo",
    [
      "clean",
      "--manifest-path",
      manifestPath,
      "--release",
      "--target",
      WASM_TARGET,
      "-p",
      "pactly-escrow",
    ],
    { cwd: contractDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (result.error || result.status !== 0) {
    // Fall back to deleting the artifact; the following build still has to
    // recreate it before it can be hashed.
    if (existsSync(wasmPath)) {
      writeFileSync(wasmPath, "");
      throw new Error("could not clean the previous escrow wasm artifact before the second build");
    }
  }
}

function writeReport(lines: string[]): void {
  mkdirSync(dirname(reportPath), { recursive: true });
  const body = `${lines.join("\n")}\n`;
  writeFileSync(reportPath, body);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `\n### Contract wasm quality gate\n\n\`\`\`\n${body}\`\`\`\n`);
  }
}

export function runContractWasmGate(): void {
  assertCargoAndTarget();

  const budget = parseBudget(readFileSync(budgetPath, "utf8"));
  const toolchain = pinnedToolchainChannel();
  const cargoVersion = commandVersion("cargo", ["--version"]);
  const rustcVersion = commandVersion("rustc", ["--version"]);

  console.error(`[contracts:gate] building ${WASM_TARGET} release wasm with toolchain ${toolchain}...`);
  buildOnce();
  const firstBytes = readFileSync(wasmPath);
  const firstDigest = createHash("sha256").update(firstBytes).digest("hex");

  console.error("[contracts:gate] cleaning the escrow artifact and building again to check reproducibility...");
  cleanOwnArtifact();
  buildOnce();
  const secondBytes = readFileSync(wasmPath);
  const secondDigest = createHash("sha256").update(secondBytes).digest("hex");

  const bytes = secondBytes.byteLength;
  const evaluation = evaluateBudget(bytes, budget);

  const report = {
    file: "pactly_escrow.wasm",
    bytes,
    sha256: secondDigest,
    toolchain,
    cargo: cargoVersion,
    rustc: rustcVersion,
    reproducible: firstDigest === secondDigest,
    firstSha256: firstDigest,
    budgetMaxBytes: budget.maxBytes,
    budgetToleranceBytes: budget.toleranceBytes,
    budgetAllowedBytes: evaluation.allowedBytes,
    budgetReason: budget.reason,
  };
  const reportLines = Object.entries(report).map(([key, value]) => `${key}: ${value}`);
  writeReport(reportLines);

  console.log(`file:       ${report.file}`);
  console.log(`bytes:      ${report.bytes}`);
  console.log(`sha256:     ${report.sha256}`);
  console.log(`toolchain:  ${report.toolchain}`);
  console.log(`cargo:      ${report.cargo}`);
  console.log(`rustc:      ${report.rustc}`);
  console.log(
    `budget:     ${budget.maxBytes} bytes (+${budget.toleranceBytes} tolerance = ${evaluation.allowedBytes} bytes allowed)`,
  );
  console.log(`reason:     ${budget.reason}`);
  console.log(`report:     ${reportPath}`);

  if (firstDigest !== secondDigest) {
    throw new Error(
      `Two builds on the same toolchain produced different wasm digests: first ${firstDigest}, second ${secondDigest}. ` +
        "The build is not reproducible; check embedded paths or build metadata before trusting the recorded digest.",
    );
  }

  if (!evaluation.ok) {
    throw new Error(
      `Escrow wasm is ${bytes} bytes, over the budget of ${budget.maxBytes} bytes ` +
        `(+${budget.toleranceBytes} tolerance = ${evaluation.allowedBytes} allowed; over by ${evaluation.overBy}). ` +
        "Update contracts/escrow/wasm-budget.json deliberately with a one-line reason if this growth is intended.",
    );
  }

  console.log("[contracts:gate] ok: reproducible digest within the size budget.");
}

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  try {
    runContractWasmGate();
  } catch (error) {
    console.error(`[contracts:gate] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
