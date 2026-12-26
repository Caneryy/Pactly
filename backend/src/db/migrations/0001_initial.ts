/**
 * Baseline migration (version 1): captures the entire `main` schema so
 * existing databases are stamped at version 1 without re-running any DDL
 * that could lose objects.
 *
 * Every table, column, index and the audit-log triggers live in
 * `backend/src/db/migrations/baseline.ts` (the shared self-heal that
 * `runMigrations` also runs on every open). This migration's `up` step
 * delegates to it, so baseline DDL has exactly one canonical source.
 *
 * Duplicate `escrow_contract_deployments` and `escrow_events` definitions
 * from the old ad-hoc DDL are removed here -- each table is declared once,
 * matching `schema.ts`.
 *
 * This file is never edited again after `main`'s current schema is frozen
 * into it. To change the schema, add a new numbered migration file instead
 * (see `docs/migrations.md`).
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";
import { selfHealBaseline } from "./baseline.js";

export const migration: Migration = {
  version: 1,
  up(sqlite: Database): void {
    selfHealBaseline(sqlite);
  },
};
