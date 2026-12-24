/**
 * `npm run -w backend audit:verify -- [--db <path>] [--expect <seq>:<hash>]`
 *
 * Checks the audit chain and exits 1 at the first broken link. The database is
 * opened read-only, so this is safe on a live one and on a backup.
 */
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import { verifyAuditChain, type AuditHead } from "../db/auditLog.js";
import * as schema from "../db/schema.js";

const { values } = parseArgs({ options: { db: { type: "string" }, expect: { type: "string" } } });

let expected: AuditHead | undefined;
if (values.expect !== undefined) {
  const match = /^([1-9]\d*):([0-9a-f]{64})$/.exec(values.expect);
  if (!match) {
    console.error("--expect must look like <seq>:<hash>, as returned by GET /admin/audit/head.");
    process.exit(2);
  }
  expected = { seq: Number(match[1]), hash: match[2]! };
}

// Loaded only when needed, so a backup can be checked without a `.env`.
const path = values.db ?? (await import("../config.js")).config.databasePath;
const sqlite = new Database(path, { readonly: true, fileMustExist: true });
const result = await verifyAuditChain(drizzle(sqlite, { schema }), expected);
sqlite.close();

if (result.ok) {
  console.log(`Audit chain is intact: ${result.entries} entries.`);
  if (result.head) console.log(`Head: ${result.head.seq}:${result.head.hash}`);
} else {
  console.error(`Audit chain is broken at entry ${result.brokenAt}: ${result.problem}.`);
  console.error(`${result.entries} entries before it are intact.`);
  process.exitCode = 1;
}
