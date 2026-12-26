# Adding a database migration (issue #260)

Pactly's SQLite schema is now versioned and ordered. Every schema change goes
through a numbered migration file under `backend/src/db/migrations/`, applied
synchronously inside a `BEGIN IMMEDIATE` transaction together with the
schema-version stamp. The applied version is recorded in a `schema_version`
table, and a database newer than this code refuses to open.

## File layout

```
backend/src/db/migrations/
  index.ts            # version framework: runMigrations, LATEST, NewerDatabaseError
  baseline.ts         # idempotent self-heal of the version-1 schema (all tables, columns, indexes, triggers)
  0001_initial.ts     # baseline migration: delegates to baseline.ts, stamps version 1
  NNNN_description.ts # your new migration
```

`backend/src/db/migrations.ts` is a thin re-export shim so existing callers
(`client.ts`, tests, `bench-queries.ts`) keep importing from `./migrations.js`.

## How to add a migration

1. Create `backend/src/db/migrations/NNNN_description.ts` where `NNNN` is the
   next number after the highest existing migration (currently `0011`).

2. Export a `migration` object with `version` (the new number) and an
   `up(sqlite)` function:

```ts
import type { Database } from "better-sqlite3";
import type { Migration } from "./index.js";

export const migration: Migration = {
  version: 12,
  up(sqlite: Database): void {
    // DDL and/or data changes, synchronously. Do NOT open your own
    // transaction -- runMigrations wraps up() and the version stamp in one
    // BEGIN IMMEDIATE transaction, so a failure rolls everything back.
    sqlite.exec(`CREATE TABLE IF NOT EXISTS example (id TEXT PRIMARY KEY)`);
  },
};
```

3. That's it. `runMigrations` (called on every open via `client.ts`) applies
   any pending migrations in ascending order, each stamped with its version,
   then self-heals the baseline schema idempotently.

## Rules

- **Synchronous only.** No `await`, no deferred step execution inside `up`.
- **No down migrations.** A failed step rolls back to the previous version
  automatically; there is no explicit reverse.
- **Idempotent DDL.** Prefer `CREATE TABLE IF NOT EXISTS` and guard `ALTER
  TABLE ... ADD COLUMN` with the exported `hasColumn(sqlite, table, column)`
  so re-running against an already-migrated database is a no-op.
- **Never replace `0001_initial.ts` or `baseline.ts`.** They capture the
  frozen `main` schema. To change the schema, add a new numbered migration.
- **Don't switch database engines, add down migrations, or alter table
  shapes/indexes outside the migration framework.**

## Concurrency

`runMigrations` takes the write lock once per step (`BEGIN IMMEDIATE`), so
two processes opening the same file queue on the busy timeout instead of
failing part-way. A failed step rolls back to the previous version.
