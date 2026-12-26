/**
 * Rebuilds the provider discovery FTS5 index (issue #363).
 *
 * Usage: `npm run search:rebuild -w backend`
 */
import { config } from "../config.js";
import { openDatabase } from "../db/client.js";
import { rebuildProviderSearchIndex } from "../db/providerSearch.js";

async function main(): Promise<void> {
  const opened = openDatabase(config.databasePath);
  try {
    const indexed = await rebuildProviderSearchIndex(opened.db);
    console.log(`Rebuilt provider search index: ${indexed} ${indexed === 1 ? "profile" : "profiles"}.`);
  } finally {
    opened.sqlite.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
