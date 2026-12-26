// Issue #360: the widget must load with a budget well below the main bundle.
// Run after `npm run -w frontend build`. Fails when the widget's JS+CSS
// (gzip) is over the budget or is not far smaller than the main entry's.
import { readFileSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
const BUDGET_BYTES = 20 * 1024;

function assetsOf(htmlName) {
  const html = readFileSync(resolve(dist, htmlName), "utf8");
  return [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
}
function gzipSize(files) {
  return files.reduce((sum, file) => sum + gzipSync(readFileSync(resolve(dist, file))).length, 0);
}

if (!existsSync(resolve(dist, "embed.html"))) {
  console.error("dist/embed.html is missing: run the frontend build first.");
  process.exit(1);
}
const embed = gzipSize(assetsOf("embed.html"));
const main = gzipSize(assetsOf("index.html"));
console.log(`embed: ${(embed / 1024).toFixed(1)} kB gzip, main: ${(main / 1024).toFixed(1)} kB gzip`);
if (embed > BUDGET_BYTES) {
  console.error(`embed is over its ${BUDGET_BYTES / 1024} kB budget`);
  process.exit(1);
}
if (embed * 4 > main) {
  console.error("embed must be well below the main bundle (under a quarter of it)");
  process.exit(1);
}
