/**
 * Issue #263: database maintenance commands, safe to run while the backend
 * is serving.
 *
 *   npm run -w backend db:backup                 # rotating backup into PACTLY_BACKUP_DIR (or data/backups)
 *   npm run -w backend db:backup -- out.sqlite   # one backup to a chosen file
 *   npm run -w backend db:check                  # full integrity check of the live database
 *   npm run -w backend db:restore -- file.sqlite # verify a backup, then replace the live database
 *
 * `backup` and `check` read through their own read-only connection, so a
 * running server keeps serving; `restore` refuses while one has the file
 * open.
 */
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { config } from "../config.js";
import { backupDatabase, checkIntegrity, restoreDatabase, writeRotatingBackup } from "./maintenance.js";

function openReadOnly(): Database.Database {
  return new Database(config.databasePath, { readonly: true, fileMustExist: true, timeout: config.sqliteBusyTimeoutMs });
}

export async function runMaintenanceCommand(args: string[], log: (line: string) => void = console.log): Promise<void> {
  const [command, target] = args;
  switch (command) {
    case "backup": {
      const sqlite = openReadOnly();
      try {
        if (target) {
          const { path, bytes } = await backupDatabase(sqlite, target);
          log(`[db:backup] wrote ${path} (${bytes} bytes)`);
        } else {
          const directory = config.backupDir || join(dirname(config.databasePath), "backups");
          const { path, pruned } = await writeRotatingBackup(sqlite, directory, config.backupKeep);
          log(`[db:backup] wrote ${path}${pruned.length > 0 ? `; pruned ${pruned.length} old backup(s)` : ""}`);
        }
      } finally {
        sqlite.close();
      }
      return;
    }
    case "check": {
      const sqlite = openReadOnly();
      try {
        checkIntegrity(sqlite, { full: true });
        log(`[db:check] ${config.databasePath} is sound`);
      } finally {
        sqlite.close();
      }
      return;
    }
    case "restore": {
      if (!target) throw new Error("Name the backup to restore: npm run -w backend db:restore -- <backup file>");
      const { previousPath } = restoreDatabase(target, config.databasePath);
      log(`[db:restore] restored ${target} to ${config.databasePath}`);
      if (previousPath) log(`[db:restore] the replaced database was kept as ${previousPath}`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command ?? ""}" -- use backup, check or restore`);
  }
}

const isCliEntry = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isCliEntry) {
  const args = process.argv.slice(2);
  runMaintenanceCommand(args).catch((error) => {
    console.error(`[db:${args[0] ?? "?"}] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
