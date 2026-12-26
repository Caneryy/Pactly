import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

test("runbooks link to real startup, shutdown, anomaly, and restore messages", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const runbooks = resolve(root, "docs/runbooks");
  const index = readFileSync(resolve(runbooks, "README.md"), "utf8");
  const source = [
    "backend/src/boot.ts",
    "backend/src/shutdown.ts",
    "backend/src/runner.ts",
    "backend/src/chain/event-worker.ts",
  ].map((path) => readFileSync(resolve(root, path), "utf8")).join("\n");
  for (const link of ["stuck-hold.md", "state-drift.md", "workers.md", "anchor.md", "partner-outage.md", "database-restore.md", "secret-rotation.md", "pause-contract.md", "demo-reset.md"]) {
    assert.ok(index.includes(`](${link})`), `index should link ${link}`);
    assert.ok(readFileSync(resolve(runbooks, link), "utf8").includes("**Do not:**"), `${link} must name unsafe actions`);
  }
  for (const message of [
    "[runner] started; see docs/runbooks/workers.md",
    "[runner] stopping; see docs/runbooks/workers.md",
    "[runner] ${error.message}. Stopping the server: restore the newest good backup",
    "[event-worker] anomaly:",
  ]) assert.ok(source.includes(message), `runbook quote no longer appears in backend/src: ${message}`);
});
