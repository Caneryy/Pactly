/**
 * Issue #262: a request's database changes as a row-level changeset, and a
 * three-way merge that applies them to a newer copy of the database.
 *
 * Used only for a request that cannot be replayed (it already called an
 * external service, so running it again would repeat that call): when its
 * conditional upload loses to another writer, its changes -- the
 * difference between the snapshot it started from and the file it left
 * behind -- are recorded and applied to the newer snapshot instead. A row
 * the other writer also changed in a different way is a conflict, never
 * overwritten.
 */
import Database from "better-sqlite3";

export type CellValue = string | number | bigint | null | Buffer;
export type Row = Record<string, CellValue>;

export interface TableChanges {
  table: string;
  /** Primary-key column names, in key order. */
  primaryKey: string[];
  inserts: Row[];
  updates: Array<{ before: Row; after: Row }>;
  deletes: Row[];
}

export interface Changeset {
  tables: TableChanges[];
}

export class MergeConflictError extends Error {
  constructor(readonly conflicts: string[]) {
    super(`The request's changes conflict with a newer write: ${conflicts.slice(0, 5).join("; ")}`);
    this.name = "MergeConflictError";
  }
}

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function sameValue(a: CellValue | undefined, b: CellValue | undefined): boolean {
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
  return a === b;
}

function sameRow(a: Row, b: Row): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

function userTables(db: Database.Database, schema: string): string[] {
  return (
    db
      .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function primaryKeyOf(db: Database.Database, schema: string, table: string): string[] {
  const columns = db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all() as Array<{ name: string; pk: number }>;
  const key = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
  // Every table in this schema declares a primary key; a table without one
  // is compared on all of its columns.
  return (key.length > 0 ? key : columns).map((column) => column.name);
}

function keyOf(row: Row, primaryKey: string[]): string {
  return JSON.stringify(primaryKey.map((column) => {
    const value = row[column];
    return Buffer.isBuffer(value) ? value.toString("base64") : typeof value === "bigint" ? value.toString() : value;
  }));
}

function readRows(db: Database.Database, schema: string, table: string): Row[] {
  return db.prepare(`SELECT * FROM ${schema}.${quote(table)}`).safeIntegers(true).all() as Row[];
}

/** Every row `ours` inserted, updated or deleted relative to `base`. Both
 * files must have the same schema (both have been through the same
 * migration before the request ran). */
export function diffDatabases(basePath: string, oursPath: string): Changeset {
  const db = new Database(oursPath, { readonly: true });
  try {
    db.prepare(`ATTACH DATABASE ? AS base`).run(basePath);
    const baseTables = new Set(userTables(db, "base"));
    const tables: TableChanges[] = [];
    for (const table of userTables(db, "main")) {
      const primaryKey = primaryKeyOf(db, "main", table);
      const before = new Map((baseTables.has(table) ? readRows(db, "base", table) : []).map((row) => [keyOf(row, primaryKey), row]));
      const changes: TableChanges = { table, primaryKey, inserts: [], updates: [], deletes: [] };
      for (const row of readRows(db, "main", table)) {
        const key = keyOf(row, primaryKey);
        const previous = before.get(key);
        if (!previous) {
          changes.inserts.push(row);
        } else {
          if (!sameRow(previous, row)) changes.updates.push({ before: previous, after: row });
          before.delete(key);
        }
      }
      changes.deletes.push(...before.values());
      if (changes.inserts.length + changes.updates.length + changes.deletes.length > 0) tables.push(changes);
    }
    return { tables };
  } finally {
    db.close();
  }
}

export function isEmptyChangeset(changeset: Changeset): boolean {
  return changeset.tables.length === 0;
}

/**
 * Applies `changeset` (base -> ours) to the database at `theirsPath`, which
 * has moved on from the same base. In one transaction, all or nothing:
 *
 * - an inserted row is added, unless a different row already has its key;
 * - an updated row takes each column we changed, unless they changed that
 *   same column to something else;
 * - a deleted row is removed, unless they changed it in the meantime;
 * - and every foreign key still holds afterwards.
 *
 * Anything else throws {@link MergeConflictError} and leaves the file as it
 * was.
 */
export function applyChangeset(theirsPath: string, changeset: Changeset): void {
  const db = new Database(theirsPath);
  try {
    db.pragma("foreign_keys = OFF");
    const conflicts: string[] = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { table, primaryKey, inserts, updates, deletes } of changeset.tables) {
        const where = primaryKey.map((column) => `${quote(column)} IS ?`).join(" AND ");
        const select = db.prepare(`SELECT * FROM ${quote(table)} WHERE ${where}`).safeIntegers(true);
        const current = (row: Row) => select.get(...primaryKey.map((column) => row[column])) as Row | undefined;
        const label = (row: Row) => `${table} ${keyOf(row, primaryKey)}`;

        for (const row of inserts) {
          const existing = current(row);
          if (existing) {
            if (!sameRow(existing, row)) conflicts.push(`${label(row)} was also inserted by another request`);
            continue;
          }
          const columns = Object.keys(row);
          try {
            db.prepare(`INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
              ...columns.map((column) => row[column]),
            );
          } catch (error) {
            conflicts.push(`${label(row)} cannot be inserted: ${(error as Error).message}`);
          }
        }

        for (const { before, after } of updates) {
          const existing = current(after);
          if (!existing) {
            conflicts.push(`${label(after)} was deleted by another request`);
            continue;
          }
          const changed = Object.keys(after).filter((column) => !sameValue(before[column], after[column]));
          const clash = changed.filter(
            (column) => !sameValue(existing[column], before[column]) && !sameValue(existing[column], after[column]),
          );
          if (clash.length > 0) {
            conflicts.push(`${label(after)} column ${clash.join(", ")} was also changed by another request`);
            continue;
          }
          try {
            db.prepare(`UPDATE ${quote(table)} SET ${changed.map((column) => `${quote(column)} = ?`).join(", ")} WHERE ${where}`).run(
              ...changed.map((column) => after[column]),
              ...primaryKey.map((column) => after[column]),
            );
          } catch (error) {
            conflicts.push(`${label(after)} cannot be updated: ${(error as Error).message}`);
          }
        }

        for (const row of deletes) {
          const existing = current(row);
          if (!existing) continue;
          if (!sameRow(existing, row)) {
            conflicts.push(`${label(row)} was changed by another request before this one deleted it`);
            continue;
          }
          db.prepare(`DELETE FROM ${quote(table)} WHERE ${where}`).run(...primaryKey.map((column) => row[column]));
        }
      }
      const broken = db.prepare(`PRAGMA foreign_key_check`).all() as Array<{ table: string; parent: string }>;
      for (const violation of broken) conflicts.push(`${violation.table} references a missing ${violation.parent} row`);
      if (conflicts.length > 0) throw new MergeConflictError(conflicts);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/** JSON for a recorded outcome: bigints and blobs survive the round trip. */
/** Which tables changed and how many rows, without any row data. */
export function changesetSummary(changeset: Changeset): string {
  return changeset.tables
    .map((t) => `${t.table}(+${t.inserts.length} ~${t.updates.length} -${t.deletes.length})`)
    .join(" ");
}

export function changesetToJson(changeset: Changeset): string {
  return JSON.stringify(changeset, (_key, value: unknown) => {
    if (typeof value === "bigint") return { $bigint: value.toString() };
    if (value && typeof value === "object" && (value as { type?: string }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data)) {
      return { $blob: Buffer.from((value as { data: number[] }).data).toString("base64") };
    }
    return value;
  });
}

export function changesetFromJson(json: string): Changeset {
  return JSON.parse(json, (_key, value: unknown) => {
    if (value && typeof value === "object") {
      if ("$bigint" in value) return BigInt((value as { $bigint: string }).$bigint);
      if ("$blob" in value) return Buffer.from((value as { $blob: string }).$blob, "base64");
    }
    return value;
  }) as Changeset;
}
