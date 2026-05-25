// Bisect msg 20: find the smallest prefix that makes parseMarkdown hang.
// Run parseMarkdown in a worker thread with a 5-second timeout per try.

import { Worker, isMainThread, workerData, parentPort } from "node:worker_threads";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const MSG_FILE = "D:/tmp/LossLess_temp/gemini-debug/pipe-20-assistant.md";

if (!isMainThread) {
  // Worker mode: parse and report timing
  const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
  const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));
  const t0 = Date.now();
  const blocks = parseMarkdown(workerData.src);
  parentPort.postMessage({ ms: Date.now() - t0, blocks: blocks.length });
} else {
  const src = fs.readFileSync(MSG_FILE, "utf8");
  console.log(`[bisect] loaded ${src.length} bytes`);

  async function tryParse(prefix, timeoutMs) {
    return new Promise((resolve) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { src: prefix },
        execArgv: ["--import", "tsx"],
      });
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        w.terminate();
        resolve({ ok: false, ms: timeoutMs });
      }, timeoutMs);
      w.once("message", (m) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: true, ms: m.ms, blocks: m.blocks });
      });
      w.once("error", (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, error: e.message });
      });
    });
  }

  // Step 1: confirm full src hangs.
  console.log("[bisect] testing full source (timeout 5s)…");
  const full = await tryParse(src, 5000);
  console.log(`  full: ${JSON.stringify(full)}`);
  if (full.ok) {
    console.log("[bisect] full parse succeeded — no hang to bisect.");
    process.exit(0);
  }

  // Step 2: binary search for hang threshold.
  let lo = 0, hi = src.length;
  while (hi - lo > 100) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await tryParse(src.slice(0, mid), 3000);
    console.log(`  len=${mid}: ${r.ok ? `OK in ${r.ms}ms` : "HANG"}`);
    if (r.ok) lo = mid;
    else hi = mid;
  }
  console.log(`[bisect] hang threshold: lo=${lo}, hi=${hi}`);
  // Dump the problematic chunk: between lo and hi
  const chunk = src.slice(Math.max(0, lo - 200), Math.min(src.length, hi + 500));
  fs.writeFileSync("D:/tmp/LossLess_temp/gemini-debug/hang-chunk.md", chunk);
  console.log(`[bisect] wrote hang-chunk.md (${chunk.length} bytes)`);
  console.log("[bisect] tail of last-OK prefix:");
  console.log("---");
  console.log(src.slice(Math.max(0, lo - 300), lo));
  console.log("--- (next 500 chars trigger hang):");
  console.log(src.slice(lo, lo + 500));
  console.log("---");
}
