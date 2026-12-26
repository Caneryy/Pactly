/** Backward-compatible entry point: re-exports the versioned migration
 * framework from `backend/src/db/migrations/index.js`. Callers that import
 * `./migrations.js` (client.ts, tests, bench-queries) keep working while
 * the numbered migrations live under `backend/src/db/migrations/`. */
export * from "./migrations/index.js";
