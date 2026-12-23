/** Run by `audit-chain.test.ts` as a separate process: appends `count`
 * entries to the database at `path`. Not itself a test file. */
import { appendAuditEntrySync, auditedTransaction } from "../src/db/auditLog.js";
import { closeDatabase, openDatabase } from "../src/db/client.js";

const [path, actor, count] = process.argv.slice(2) as [string, string, string];
const result = openDatabase(path);
for (let index = 0; index < Number(count); index += 1) {
  auditedTransaction(result.db, (tx) => appendAuditEntrySync(tx, { actorWallet: actor, role: "client", action: "build.fund" }));
}
closeDatabase(result);
