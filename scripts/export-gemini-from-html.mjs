// Local Gemini conversion: load saved HTML, scrape messages with the SAME
// walker the content script uses, parse + render PDF/MD/DOCX locally.
//
// Usage:
//   npx tsx scripts/export-gemini-from-html.mjs [path-to.html] [out-dir]
//
// Bypasses the browser extension entirely. Useful when the extension fails
// in-tab and we have a saved HTML copy of the chat.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const HTML_FILE =
  process.argv[2] ||
  "D:/tmp/LossLess_temp/Casual Greeting and Project Inquiry - Google Gemini.html";
const OUT_DIR = process.argv[3] || "D:/tmp/LossLess_temp/gemini-debug";
fs.mkdirSync(OUT_DIR, { recursive: true });

console.log(`[gemini] loading ${HTML_FILE}`);
const html = fs.readFileSync(HTML_FILE, "utf8");
const dom = new JSDOM(html, { url: "https://gemini.google.com/u/1/app/local-debug" });

// Wire DOM globals the content script and renderers expect.
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLImageElement = dom.window.HTMLImageElement;
globalThis.location = dom.window.location;
// Use Node's perf hooks, NOT jsdom's window.performance — jsdom proxies into
// Node's globalThis.performance, which we'd then proxy back, producing an
// infinite recursion the moment renderPdf calls performance.now().
const { performance: nodePerf } = await import("node:perf_hooks");
globalThis.performance = nodePerf;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.btoa = (s) => Buffer.from(s, "binary").toString("base64");
globalThis.atob = (s) => Buffer.from(s, "base64").toString("binary");

// Stub chrome.* so the content-script module doesn't blow up at import time.
globalThis.chrome = {
  runtime: {
    id: "local-debug",
    sendMessage: () => Promise.resolve(),
    onMessage: { addListener: () => {} },
    onConnect: { addListener: () => {} },
    lastError: undefined,
  },
};

// Import the real modules.
const geminiMod = await import(proj("src/content/gemini.ts"));
const { renderPdf } = await import(proj("src/renderers/pdf/index.ts"));
const { renderMarkdown } = await import(proj("src/renderers/markdown/index.ts"));
const { measureConversation, languagesInConversation } = await import(
  proj("src/lib/work-units.ts")
);

// Side-channel: gemini.ts writes each msg.markdown to __losslessDumpDir using
// the fs handle we provide, BEFORE parseMarkdown runs. That way even if the
// parser hangs (sync, can't be interrupted), the dump is already on disk.
globalThis.__losslessDumpDir = OUT_DIR;
globalThis.__losslessFs = fs;
// Hard timeout on buildConversation so the script doesn't hang forever when
// msg 20 trips the parser bug.
let conversation;
try {
  conversation = await Promise.race([
    geminiMod.buildConversation(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("buildConversation timed out after 30s")), 30_000)
    ),
  ]);
} catch (err) {
  console.error(`[gemini] FATAL: ${err.message}`);
  // Dump what we captured before the hang.
  for (let k = 0; k < globalThis.__losslessDump.length; k++) {
    fs.writeFileSync(path.join(OUT_DIR, `pipe-${k + 1}.md`), globalThis.__losslessDump[k]);
  }
  console.error(`[gemini] dumped ${globalThis.__losslessDump.length} markdown chunks to ${OUT_DIR}/pipe-*.md`);
  process.exit(1);
}

// Strip image bytesB64 from the JSON dump so the file stays small.
const slim = {
  ...conversation,
  messages: conversation.messages.map((m) => ({
    ...m,
    blocks: m.blocks.map((b) =>
      b.type === "image" ? { ...b, bytesB64: b.bytesB64 ? `<${b.bytesB64.length}B base64>` : undefined } : b
    ),
  })),
};
fs.writeFileSync(path.join(OUT_DIR, "conversation.json"), JSON.stringify(slim, null, 2));
console.log(`[gemini] conversation: ${conversation.messages.length} messages, title="${conversation.title}"`);

// Markdown.
const md = renderMarkdown(conversation);
fs.writeFileSync(path.join(OUT_DIR, "output.md"), md);
console.log(`[gemini] wrote output.md (${md.length} bytes)`);

// PDF.
const work = measureConversation(conversation);
const langs = languagesInConversation(conversation);
console.log(`[gemini] work units: ${work.totalUnits.toFixed(0)}, languages: ${langs.join(", ") || "(none)"}`);

const t0 = Date.now();
const pdfBytes = await renderPdf(conversation, {
  totalUnits: work.totalUnits,
  languages: langs,
  onProgress: () => {},
});
const t1 = Date.now();
fs.writeFileSync(path.join(OUT_DIR, "output.pdf"), pdfBytes);
console.log(`[gemini] wrote output.pdf (${pdfBytes.length} bytes) in ${t1 - t0}ms`);
