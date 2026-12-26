/**
 * Versioned, ordered, synchronous database migrations (issue #260).
 *
 * Each migration is a numbered `up(sqlite)` step. Steps run inside a single
 * `BEGIN IMMEDIATE` transaction together with the schema-version stamp, so
 * a failed step rolls back to the previous version and the version only
 * ever advances when a step fully commits.
 *
 * The applied schema version is recorded in a `schema_version` table. A
 * database whose version is newer than this code refuses to open.
 *
 * Migrations live in this directory as `NNNN_description.ts` files, added
 * in ascending order. `0001_initial.ts` is the baseline: it captures the
 * entire `main` schema (every table, column, index and the audit-log
 * triggers) so that existing databases are stamped at version 1 without
 * losing objects. `runMigrations` also self-heals the baseline schema on
 * every open, so a database restored from an older or mid-way backup picks
 * up any missing column instead of failing later.
 *
 * See `docs/migrations.md` for how to add a migration.
 */

import type { Database } from "better-sqlite3";

import { selfHealBaseline, INDEXES as BASELINE_INDEXES } from "./baseline.js";
import { migration as initialMigration } from "./0001_initial.js";
import { migration as chainEventAnomaliesMigration } from "./0002_chain_event_anomalies.js";
import { migration as conflictWarningPairsMigration } from "./0003_conflict_warning_pairs.js";
import { migration as reviewRepliesMigration } from "./0004_review_replies_and_reports.js";
import { migration as staffMembersMigration, STAFF_INDEXES, ensureStaffIndexes } from "./0005_staff_members.js";
import { migration as swapPathMigration } from "./0006_swap_path.js";
import { migration as streamNotificationsOperationsMigration } from "./0007_stream_notifications_operations.js";
import { migration as emailAndProviderSearchMigration, EMAIL_INDEXES, ensureEmailIndexes } from "./0008_email_and_provider_search.js";
import { migration as shopEmbedOriginsMigration } from "./0009_shop_embed_origins.js";
import { migration as cacheEntriesMigration } from "./0010_cache_entries.js";
import { migration as splitResolutionMigration, ANOMALY_INDEXES, ensureAnomalyIndexes } from "./0011_split_resolution_dispute_confirmation_anomalies.js";

export interface Migration {
  /** Monotonically increasing version number. Applied in ascending order. */
  readonly version: number;
  /**
   * Applies DDL and/or data changes synchronously. The runner wraps this
   * and the version stamp in one transaction, so an `up` step must not open
   * its own transaction.
   */
  readonly up: (sqlite: Database) => void;
  /** Set when the step rebuilds a table: SQLite ignores the pragma inside a
   * transaction, so the runner switches foreign keys off around it and checks
   * them before committing. */
  readonly foreignKeysOff?: boolean;
}

/** The schema version this code understands. Bump this and add a migration
 * file whenever the database schema changes. */
export const MIGRATIONS: readonly Migration[] = [
  initialMigration,
  chainEventAnomaliesMigration,
  conflictWarningPairsMigration,
  reviewRepliesMigration,
  staffMembersMigration,
  swapPathMigration,
  streamNotificationsOperationsMigration,
  emailAndProviderSearchMigration,
  shopEmbedOriginsMigration,
  cacheEntriesMigration,
  splitResolutionMigration,
];
export const LATEST = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export const SCHEMA_VERSION_TABLE = "schema_version";

/** Thrown by {@link runMigrations} when the database's schema version is
 * newer than {@link LATEST}: the code cannot safely open it. */
export class NewerDatabaseError extends Error {
  constructor(readonly databaseVersion: number, readonly latest: number) {
    super(
      `Pactly's database is at schema version ${databaseVersion}, but this code only understands up to ${latest}. ` +
        "Restore a matching database or upgrade Pactly before opening it.",
    );
    this.name = "NewerDatabaseError";
  }
}

export { selfHealBaseline } from "./baseline.js";
export { hasColumn, ensureIndexes } from "./baseline.js";

/** Every index a fully migrated database carries. */
export const INDEXES = [...BASELINE_INDEXES, ...STAFF_INDEXES, ...EMAIL_INDEXES, ...ANOMALY_INDEXES];

function ensureVersionTable(sqlite: Database): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS ${SCHEMA_VERSION_TABLE} (version INTEGER NOT NULL)`);
}

function getVersion(sqlite: Database): number {
  const row = sqlite.prepare(`SELECT version FROM ${SCHEMA_VERSION_TABLE} LIMIT 1`).get() as
    | { version: number }
    | undefined;
  return row?.version ?? 0;
}

function setVersion(sqlite: Database, version: number): void {
  const row = sqlite.prepare(`SELECT version FROM ${SCHEMA_VERSION_TABLE} LIMIT 1`).get() as
    | { version: number }
    | undefined;
  if (row) {
    sqlite.prepare(`UPDATE ${SCHEMA_VERSION_TABLE} SET version = ?`).run(version);
  } else {
    sqlite.prepare(`INSERT INTO ${SCHEMA_VERSION_TABLE} (version) VALUES (?)`).run(version);
  }
}

/** Runs one migration step and stamps its version in the same transaction,
 * so a failed step rolls back to the previous version. */
function runMigration(sqlite: Database, migration: Migration): void {
  if (migration.foreignKeysOff) sqlite.pragma("foreign_keys = OFF");
  try {
    sqlite
      .transaction(() => {
        // Another connection may have applied this step since the caller read
        // the version; the write lock is held now, so this read is current.
        if (getVersion(sqlite) >= migration.version) return;
        migration.up(sqlite);
        if (migration.foreignKeysOff) {
          const broken = sqlite.pragma("foreign_key_check") as unknown[];
          if (broken.length > 0) {
            throw new Error(`migration ${migration.version} left ${broken.length} broken foreign key(s)`);
          }
        }
        setVersion(sqlite, migration.version);
      })
      .immediate();
  } finally {
    if (migration.foreignKeysOff) sqlite.pragma("foreign_keys = ON");
  }
}

/**
 * Applies the schema versioning on every database open:
 *
 * - creates the `schema_version` table if needed;
 * - refuses to open a database newer than {@link LATEST};
 * - runs the pending migration steps in order, each in its own transaction
 *   stamped with its version (a failed step rolls back);
 * - self-heals the baseline schema (idempotent column/index guards) so a
 *   database missing a column -- e.g. restored from an older or mid-way
 *   backup -- is repaired on open rather than failing later.
 *
 * All steps execute synchronously. Safe to call on every open -- a database
 * already at the latest version is otherwise untouched apart from the
 * idempotent self-heal.
 */
export function runMigrations(sqlite: Database): void {
  sqlite.pragma("foreign_keys = ON");
  ensureVersionTable(sqlite);
  const current = getVersion(sqlite);
  if (current > LATEST) {
    throw new NewerDatabaseError(current, LATEST);
  }
  // A later step may alter a baseline table, so an already stamped database
  // that is missing one is repaired before the pending steps run.
  if (current >= 1) selfHealBaseline(sqlite);
  for (const migration of MIGRATIONS.filter((m) => m.version > current)) {
    runMigration(sqlite, migration);
  }
  selfHealBaseline(sqlite);
  ensureStaffIndexes(sqlite);
  ensureEmailIndexes(sqlite);
  ensureAnomalyIndexes(sqlite);
}

export { getVersion, setVersion, runMigration, ensureVersionTable };
