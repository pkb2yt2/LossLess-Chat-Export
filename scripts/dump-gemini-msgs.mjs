// Dump each scraped Gemini message's markdown (WITHOUT running parseMarkdown
// — we need to inspect msg 20 that hangs the parser).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const HTML_FILE = "D:/tmp/LossLess_temp/Casual Greeting and Project Inquiry - Google Gemini.html";
const OUT_DIR = "D:/tmp/LossLess_temp/gemini-debug";
fs.mkdirSync(OUT_DIR, { recursive: true });

const html = fs.readFileSync(HTML_FILE, "utf8");
const dom = new JSDOM(html, { url: "https://gemini.google.com/u/1/app/local-debug" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLImageElement = dom.window.HTMLImageElement;
globalThis.location = dom.window.location;
const { performance: nodePerf } = await import("node:perf_hooks");
globalThis.performance = nodePerf;
globalThis.DOMParser = dom.window.DOMParser;
globalThis.btoa = (s) => Buffer.from(s, "binary").toString("base64");
globalThis.chrome = {
  runtime: {
    id: "local-debug",
    sendMessage: () => Promise.resolve(),
    onMessage: { addListener: () => {} },
    onConnect: { addListener: () => {} },
    lastError: undefined,
  },
};

// Pull scrapeDom out of the module — it's not exported, so we replicate the
// query and call nodeToMarkdown via re-export. Simpler: hack — temporarily
// override buildConversation to expose scrapeDom output before parseMarkdown.
//
// Easier still: monkey-patch parseMarkdown to dump and throw.
// Walker is replicated below (matches gemini.ts).

function findMathSource(el) {
  const ann = el.querySelector?.('annotation[encoding="application/x-tex"]');
  return ann?.textContent ?? null;
}
function isInsideCode(el) {
  let cur = el.parentElement;
  while (cur) {
    const t = cur.tagName.toLowerCase();
    if (t === "code" || t === "pre" || t === "code-block") return true;
    cur = cur.parentElement;
  }
  return false;
}
function looksLikeLatex(s) {
  if (!s) return false;
  if (/[|<>]\s*(?:sort|uniq|grep|awk|sed|head|tail|cat|tee|cut|tr|xargs|find)\b/i.test(s)) return false;
  if (/\\[A-Za-z]+/.test(s)) return true;
  if (/[_^]\{[^}]+\}/.test(s)) return true;
  if (/\\begin\{/.test(s)) return true;
  return false;
}
function walk(node) {
  if (node.nodeType === 3) return (node.textContent ?? "").replace(/[ \t]+/g, " ");
  if (node.nodeType !== 1) return "";
  const el = node;
  const tag = el.tagName.toLowerCase();
  if (el.classList?.contains("cdk-visually-hidden") || el.classList?.contains("screen-reader-user-query-label")) return "";
  if (el.getAttribute("aria-hidden") === "true" && tag !== "math") return "";
  if (el.classList?.contains("math-inline") || el.classList?.contains("katex")) {
    if (isInsideCode(el)) return el.textContent ?? "";
    const m = (el.getAttribute("data-math") || findMathSource(el))?.trim();
    if (m && looksLikeLatex(m)) return `$${m}$`;
    if (m) return m;
    return "";
  }
  if (el.classList?.contains("math-block") || el.classList?.contains("math-display")) {
    if (isInsideCode(el)) return el.textContent ?? "";
    const m = (el.getAttribute("data-math") || findMathSource(el))?.trim();
    if (m && looksLikeLatex(m)) return `\n\n$$\n${m}\n$$\n\n`;
    if (m) return m;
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
  if (tag === "u") return "*" + kids(el) + "*";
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
  if (tag === "table") {
    const rows = [];
    for (const tr of el.querySelectorAll("tr")) {
      const cells = [];
      for (const td of tr.querySelectorAll("th, td")) {
        cells.push(kids(td).trim().replace(/\|/g, "\\|").replace(/\n+/g, " "));
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return "";
    const sep = rows[0].map(() => "---");
    const lines = ["| " + rows[0].join(" | ") + " |", "| " + sep.join(" | ") + " |"];
    for (let i = 1; i < rows.length; i++) lines.push("| " + rows[i].join(" | ") + " |");
    return "\n\n" + lines.join("\n") + "\n\n";
  }
  return kids(el);
}
function kids(el) {
  let out = "";
  for (const c of Array.from(el.childNodes)) out += walk(c);
  return out;
}

const nodes = document.querySelectorAll(
  ".conversation-container user-query, .conversation-container model-response, " +
  "[data-test-id='conversation-turn'] user-query, [data-test-id='conversation-turn'] model-response"
);
const fallback = nodes.length === 0 ? document.querySelectorAll("user-query, model-response") : nodes;
console.log(`[dump] found ${fallback.length} candidate nodes`);
let idx = 0;
for (const node of fallback) {
  idx += 1;
  const tag = node.tagName.toLowerCase();
  const role = tag === "user-query" ? "user" : "assistant";
  const container = role === "user"
    ? (node.querySelector(".query-text") || node)
    : (node.querySelector("message-content .markdown, message-content") || node);
  const text = (container.textContent ?? "").trim();
  if (!text) { console.log(`  msg ${idx} ${role}: EMPTY`); continue; }
  const md = walk(container).trim();
  fs.writeFileSync(path.join(OUT_DIR, `raw-${idx}-${role}.md`), md);
  console.log(`  msg ${idx} ${role}: ${md.length} bytes -> raw-${idx}-${role}.md`);
}
