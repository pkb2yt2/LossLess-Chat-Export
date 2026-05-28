// Bisect the Grok message to find the line range that triggers the parseMarkdown hang.
// Runs each candidate slice in a child worker with a hard timeout. The narrowest
// hanging slice is printed at the end.
//
// npx tsx scripts/bisect-grok-parse.ts

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const SELF = fileURLToPath(import.meta.url);

const INPUT = "D:\\tmp\\LossLess_temp\\grok\\load-responses.json";

interface GrokResponse { responseId: string; message: string; sender: string; }
interface LoadResponsesBody { responses: GrokResponse[]; }

if (!isMainThread) {
  // Worker: import parser and try to parse. If it returns, post "ok". If it
  // throws, post the error. If it never returns, the main thread terminates.
  const src = workerData as string;
  // Dynamic import so a syntax-error in parser doesn't crash the worker startup.
  import("../src/lib/markdown-parser").then(mod => {
    try {
      const blocks = mod.parseMarkdown(src);
      parentPort!.postMessage({ ok: true, blocks: blocks.length });
    } catch (e) {
      parentPort!.postMessage({ ok: false, error: (e as Error).message });
    }
  });
} else {
  const body = JSON.parse(fs.readFileSync(INPUT, "utf8")) as LoadResponsesBody;
  const target = body.responses[3].message;
  const lines = target.split("\n");
  console.log(`Target has ${lines.length} lines, ${target.length} chars`);

  // Returns true if the slice [0, endLine) parses within timeoutMs.
  function tryParse(endLine: number, timeoutMs = 2500): Promise<{ ok: boolean; detail: string }> {
    return new Promise(resolve => {
      const src = lines.slice(0, endLine).join("\n");
      const w = new Worker(SELF, { workerData: src });
      let settled = false;
      const t = setTimeout(() => {
        if (settled) return;
        settled = true;
        w.terminate();
        resolve({ ok: false, detail: "TIMEOUT" });
      }, timeoutMs);
      w.once("message", m => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        w.terminate();
        if (m.ok) resolve({ ok: true, detail: `ok ${m.blocks} blocks` });
        else resolve({ ok: false, detail: `THREW: ${m.error}` });
      });
      w.once("error", e => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        resolve({ ok: false, detail: `WORKER_ERR: ${e.message}` });
      });
    });
  }

  (async () => {
    // Binary search: find smallest endLine where tryParse hangs (timeout).
    // First confirm the full message hangs and the empty prefix parses.
    const all = await tryParse(lines.length);
    console.log(`Full (${lines.length} lines): ${all.detail}`);
    if (all.ok) {
      console.log("Full parse succeeded — nothing to bisect.");
      return;
    }

    let lo = 0;          // known good
    let hi = lines.length; // known bad
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const r = await tryParse(mid);
      console.log(`  [0..${mid}) → ${r.detail}`);
      if (r.ok) lo = mid; else hi = mid;
    }
    console.log(`\nFirst BAD endLine: ${hi} (good up to ${lo})`);
    console.log(`Offending line (1-indexed ${hi}):`);
    console.log(`  >>> ${JSON.stringify(lines[hi - 1])}`);
    console.log(`Context (lines ${Math.max(1, hi - 4)}..${Math.min(lines.length, hi + 4)}):`);
    for (let i = Math.max(0, hi - 5); i < Math.min(lines.length, hi + 4); i++) {
      const marker = i === hi - 1 ? ">>" : "  ";
      console.log(`${marker} ${String(i + 1).padStart(4)}: ${lines[i]}`);
    }
  })();
}
