/**
 * Issue #263 test fixture (not a test itself): a second process writing to
 * the same SQLite file as the test, through the real `openDatabase`. Each
 * write holds the write lock for a few milliseconds so the two processes
 * genuinely contend, and reads before it writes -- the shape a deferred
 * transaction cannot survive under contention. Reports how many writes succeeded and the first error.
 *
 *   argv: <database path> <row prefix> <rows>
 */
import { closeDatabase, openDatabase } from "../../src/db/client.js";

const [path, prefix, rowsArg] = process.argv.slice(2) as [string, string, string];
const rows = Number(rowsArg);
const { db, sqlite } = openDatabase(path);
const insert = sqlite.prepare(`INSERT INTO categories (id, name, slug) VALUES (?, ?, ?)`);
const count = sqlite.prepare(`SELECT COUNT(*) AS n FROM categories`);

function hold(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // keep the write lock held
  }
}

process.send?.({ ready: true });
process.once("message", () => {
  let written = 0;
  let error: string | null = null;
  for (let i = 0; i < rows; i += 1) {
    try {
      db.transaction(() => {
        // Read, then write: the shape that fails outright under a deferred
        // transaction when the other process wrote in between.
        count.get();
        hold(1);
        insert.run(`${prefix}-${i}`, `${prefix} ${i}`, `${prefix}-${i}`);
        hold(3);
      });
      written += 1;
    } catch (caught) {
      error ??= (caught as Error).message;
    }
  }
  closeDatabase({ sqlite });
  process.send?.({ written, error }, () => process.exit(0));
});
