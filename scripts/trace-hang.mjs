// Trace what parseInline does on the minimal repro.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const { parseMarkdown, parseInline } = await import(proj("src/lib/markdown-parser.ts"));

const tests = [
  "abc",
  "```",
  "```a",
  "```ab",
  "``a",
  "`a",
  "```c",
  "```code",
  "```code ",
  "```code s",
];

for (const t of tests) {
  process.stdout.write(`input ${JSON.stringify(t)} (len=${t.length}): `);
  const t0 = Date.now();
  let resolved = false;
  // Use setImmediate timeout from outside; parseMarkdown is sync, so this
  // only works if it returns in our 500ms budget.
  try {
    const blocks = parseMarkdown(t);
    process.stdout.write(`ok in ${Date.now() - t0}ms (${blocks.length} blocks)\n`);
    resolved = true;
  } catch (e) {
    process.stdout.write(`threw: ${e.message}\n`);
  }
  if (Date.now() - t0 > 500) {
    process.stdout.write("SLOW — stop\n");
    break;
  }
}
