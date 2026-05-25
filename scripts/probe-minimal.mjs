// Reduce hang to a minimal repro.
import { Worker, isMainThread, workerData, parentPort } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

if (!isMainThread) {
  const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
  const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));
  const t0 = Date.now();
  const blocks = parseMarkdown(workerData.src);
  parentPort.postMessage({ ms: Date.now() - t0, blocks: blocks.length });
} else {
  async function tryParse(src, timeoutMs = 3000) {
    return new Promise((resolve) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { src },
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
    });
  }

  const cases = [
    ["just text", "hello world"],
    ["backtick fence ok", "```js\nfoo\n```"],
    ["backtick fence space (no body)", "```code snippet"],
    ["backtick fence space + body", "```code snippet\nfoo bar\n```"],
    ["3 backticks no fence (inline)", "abc ``` def ``` ghi"],
    ["triple-tick + lots of content (no close)", "```code snippet\n" + "x".repeat(1000)],
    ["asm-ish small", "```code snippet\nsection .text\nlock cmpxchg [rdi], edx\n; comment\n```"],
    ["asm bigger", "```code snippet\n" + ("section .text\nlock cmpxchg [rdi], edx\n; ; ; comment ;\n").repeat(20) + "```"],
    ["nested inline backticks inside paragraph", "a `code` b `code` c"],
    ["unclosed inline backtick", "a `code b"],
    ["many `…` inline runs", "x ".repeat(2000) + "y"],
  ];

  for (const [name, src] of cases) {
    const r = await tryParse(src);
    console.log(`${name.padEnd(45)} len=${src.length.toString().padStart(6)} ${r.ok ? `OK ${r.ms}ms` : "HANG"}`);
  }
}
