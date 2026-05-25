// Local Gemini debug: load saved HTML, run scrapeDom + parseMarkdown, find
// which message hangs and dump it for offline analysis.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const HTML_FILE = process.argv[2] || "D:/tmp/LossLess_temp/Casual Greeting and Project Inquiry - Google Gemini.html";
const OUT_DIR = "D:/tmp/LossLess_temp/gemini-debug";
fs.mkdirSync(OUT_DIR, { recursive: true });

console.log(`[debug] loading ${HTML_FILE}`);
const html = fs.readFileSync(HTML_FILE, "utf8");
const dom = new JSDOM(html, { url: "https://gemini.google.com/u/1/app/abc123" });

// Globals the content script expects
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLImageElement = dom.window.HTMLImageElement;
globalThis.location = dom.window.location;
globalThis.performance = dom.window.performance ?? { now: () => Date.now() };
globalThis.DOMParser = dom.window.DOMParser;
// Stub chrome.runtime so emitProgress is a no-op
globalThis.chrome = {
  runtime: {
    id: "debug",
    sendMessage: () => Promise.resolve(),
    onMessage: { addListener: () => {} },
    onConnect: { addListener: () => {} },
    lastError: undefined,
  },
};
globalThis.btoa = (s) => Buffer.from(s, "binary").toString("base64");
globalThis.setTimeout = setTimeout;

const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));

// Reproduce scrapeDom logic inline (rather than importing it — buildConversation
// pulls in chrome.* heavily). We replicate just the walker bits.
function scrapeMessages() {
  const nodes = document.querySelectorAll(
    ".conversation-container user-query, .conversation-container model-response, " +
    "[data-test-id='conversation-turn'] user-query, [data-test-id='conversation-turn'] model-response"
  );
  const fallback = nodes.length === 0 ? document.querySelectorAll("user-query, model-response") : nodes;
  console.log(`[debug] found ${fallback.length} candidate nodes`);
  const out = [];
  for (const node of fallback) {
    const tag = node.tagName.toLowerCase();
    const role = tag === "user-query" ? "user" : "assistant";
    const container = role === "user"
      ? (node.querySelector(".query-text") || node)
      : (node.querySelector("message-content .markdown, message-content") || node);
    const text = (container.textContent ?? "").trim();
    if (!text) continue;
    out.push({ role, text, container });
  }
  return out;
}

const messages = scrapeMessages();
console.log(`[debug] ${messages.length} non-empty messages`);

// For each message, build the same markdown the real walker would produce,
// using a faithful copy of nodeToMarkdown so the parseMarkdown input matches.
// Easier path: import the real gemini.ts walker via the content script's
// nodeToMarkdown function. Re-implement what we need.

async function buildMarkdown(container) {
  return walk(container);
}

function walk(node) {
  if (node.nodeType === 3) {
    return (node.textContent ?? "").replace(/[ \t]+/g, " ");
  }
  if (node.nodeType !== 1) return "";
  const el = node;
  const tag = el.tagName.toLowerCase();

  if (el.classList?.contains("cdk-visually-hidden") || el.classList?.contains("screen-reader-user-query-label")) return "";
  if (el.getAttribute && el.getAttribute("aria-hidden") === "true" && tag !== "math") return "";

  if (el.classList?.contains("math-inline") || el.classList?.contains("katex")) {
    const m = (el.getAttribute("data-math") || findMathSource(el))?.trim();
    if (m) return `$${m}$`;
    return "";
  }
  if (el.classList?.contains("math-block") || el.classList?.contains("math-display")) {
    const m = (el.getAttribute("data-math") || findMathSource(el))?.trim();
    if (m) return `\n\n$$\n${m}\n$$\n\n`;
    return "";
  }
  if (tag === "code-block" || tag === "pre") {
    const codeEl = el.querySelector("code") || el;
    const raw = codeEl.textContent ?? "";
    return "\n\n```\n" + raw.replace(/^\n/, "").replace(/\n$/, "") + "\n```\n\n";
  }
  if (tag === "code") return "`" + (el.textContent ?? "") + "`";
  if (tag === "strong" || tag === "b") return "**" + kids(el) + "**";
  if (tag === "em" || tag === "i") return "*" + kids(el) + "*";
  if (tag === "s" || tag === "strike" || tag === "del") return "~~" + kids(el) + "~~";
  if (tag === "a") {
    const href = el.getAttribute("href") || "";
    const txt = kids(el).trim() || href;
    return href ? `[${txt}](${href})` : txt;
  }
  if (tag === "br") return "  \n";
  if (/^h[1-6]$/.test(tag)) return "\n\n" + "#".repeat(Number(tag[1])) + " " + kids(el).trim() + "\n\n";
  if (tag === "p") {
    const t = kids(el).trim();
    return t ? "\n\n" + t + "\n\n" : "";
  }
  if (tag === "ul" || tag === "ol") {
    const items = Array.from(el.children).filter(c => c.tagName.toLowerCase() === "li");
    let out = "\n\n";
    for (let i = 0; i < items.length; i++) {
      const marker = tag === "ol" ? `${i + 1}.` : "*";
      out += marker + " " + kids(items[i]).trim() + "\n";
    }
    return out + "\n";
  }
  if (tag === "blockquote") {
    const inner = kids(el).trim();
    return inner ? "\n\n" + inner.split("\n").map(l => "> " + l).join("\n") + "\n\n" : "";
  }
  if (tag === "hr") return "\n\n---\n\n";
  return kids(el);
}

function kids(el) {
  let out = "";
  for (const c of Array.from(el.childNodes)) out += walk(c);
  return out;
}

function findMathSource(el) {
  const ann = el.querySelector?.('annotation[encoding="application/x-tex"]');
  return ann?.textContent ?? null;
}

// Build markdown for each message, then time parseMarkdown.
const results = [];
for (let i = 0; i < messages.length; i++) {
  const m = messages[i];
  const md = await buildMarkdown(m.container);
  const t0 = Date.now();
  let parsed = null;
  let elapsedMs = 0;
  let timedOut = false;

  // We can't kill a synchronous parse from outside in JS. Instead we run it in
  // a worker. Easier: just call it and let Node detect long blocks.
  // For diagnosis: cap input size warning. The parser is sync; if it hangs we
  // freeze, which IS the symptom we're hunting.
  console.log(`[debug] msg ${i + 1}/${messages.length} role=${m.role} mdLen=${md.length} — parsing…`);
  parsed = parseMarkdown(md);
  elapsedMs = Date.now() - t0;
  console.log(`[debug]   → ${elapsedMs}ms, ${parsed.length} blocks`);
  if (elapsedMs > 1000) {
    console.log(`[debug]   SLOW: dumping markdown to msg-${i + 1}.md`);
    fs.writeFileSync(path.join(OUT_DIR, `msg-${i + 1}-slow.md`), md);
  }
  results.push({ i: i + 1, role: m.role, mdLen: md.length, parseMs: elapsedMs, blocks: parsed.length });
  // Also write each message so we can inspect.
  fs.writeFileSync(path.join(OUT_DIR, `msg-${i + 1}-${m.role}.md`), md);
}

console.log("\n[debug] summary:");
for (const r of results) {
  const mark = r.parseMs > 500 ? " ⚠ SLOW" : "";
  console.log(`  msg ${r.i.toString().padStart(2)} ${r.role.padEnd(9)} mdLen=${r.mdLen.toString().padStart(6)} parseMs=${r.parseMs.toString().padStart(5)} blocks=${r.blocks}${mark}`);
}
console.log("\n[debug] done.");
