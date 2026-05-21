// Benchmark the renderers using the REAL ChatGPT conversation JSON.
// This is the actual extension's input shape — measurements are realistic.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const JSON_FILE = process.argv[2] || "D:/tmp/LossLess_temp/chatgpt-stress.json";
const OUT_DIR = "D:/tmp/LossLess_temp/bench";
fs.mkdirSync(OUT_DIR, { recursive: true });

const baseDom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = baseDom.window.DOMParser;
globalThis.document = baseDom.window.document;
globalThis.window = baseDom.window;
globalThis.Node = baseDom.window.Node;
globalThis.Element = baseDom.window.Element;

const LOG_FILE = path.join(OUT_DIR, "bench.log");
fs.writeFileSync(LOG_FILE, "");
const t = (label, ms) => {
  const line = `  [${ms.toFixed(0).padStart(6)} ms]  ${label}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + "\n");
};
const log = (s) => { console.log(s); fs.appendFileSync(LOG_FILE, s + "\n"); };
const stamp = () => performance.now();
let mark = stamp();

// 1. Load the JSON
const raw = JSON.parse(fs.readFileSync(JSON_FILE, "utf8"));
t("load JSON", stamp() - mark); mark = stamp();
console.log(`  conversation: ${raw.title}`);
console.log(`  messages in mapping: ${Object.keys(raw.mapping).length}`);

// 2. Walk active branch (same logic as the extension's content script)
function flattenActiveBranch(data) {
  const path = [];
  let cursor = data.current_node;
  const guard = new Set();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const node = data.mapping[cursor];
    if (!node) break;
    path.push(node);
    cursor = node.parent;
  }
  return path.reverse();
}
function extractTextFromContent(content) {
  if (!content) return "";
  if (content.content_type === "text" && content.parts) {
    return content.parts.map(p => typeof p === "string" ? p : (p?.text ?? "")).join("\n\n");
  }
  if (content.content_type === "multimodal_text" && content.parts) {
    return content.parts.map(p => {
      if (typeof p === "string") return p;
      if (p && typeof p === "object" && typeof p.text === "string") return p.text;
      return "";
    }).filter(Boolean).join("\n\n");
  }
  if (content.content_type === "code" && typeof content.text === "string") {
    return "```\n" + content.text + "\n```";
  }
  if (typeof content.text === "string") return content.text;
  return "";
}

const branch = flattenActiveBranch(raw);
const messages = [];
for (const node of branch) {
  const m = node.message;
  if (!m) continue;
  if (m.metadata?.is_visually_hidden_from_conversation) continue;
  const role = m.author.role;
  if (role === "system") continue;
  const text = extractTextFromContent(m.content).trim();
  if (!text) continue;
  messages.push({ id: m.id, role, markdown: text });
}
t("walk branch + extract text", stamp() - mark); mark = stamp();
console.log(`  active branch messages: ${messages.length}`);
const totalText = messages.reduce((s, m) => s + m.markdown.length, 0);
console.log(`  total markdown bytes: ${totalText}`);

// 3. Parse each message's markdown
const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));
const blockCounts = [];
for (const m of messages) {
  const ms0 = stamp();
  m.blocks = parseMarkdown(m.markdown);
  blockCounts.push(stamp() - ms0);
}
t(`parseMarkdown × ${messages.length}`, blockCounts.reduce((a,b)=>a+b,0));
mark = stamp();

const conversation = {
  title: raw.title || "Conversation",
  platform: "chatgpt",
  model: raw.default_model_slug,
  createdAt: raw.create_time ? new Date(raw.create_time * 1000).toISOString() : undefined,
  url: `https://chatgpt.com/c/${raw.conversation_id}`,
  messages,
};

// 4. Measure conversation
const { measureConversation, languagesInConversation } = await import(proj("src/lib/work-units.ts"));
const work = measureConversation(conversation);
const langs = languagesInConversation(conversation);
t("measureConversation", stamp() - mark); mark = stamp();
console.log(`  blocks=${work.blocks} codeBytes=${work.codeBytes} math=${work.mathCount} units=${work.totalUnits.toFixed(0)}`);
console.log(`  languages: ${langs.join(", ") || "(none)"}`);

// 5. Markdown
const { renderMarkdown } = await import(proj("src/renderers/markdown/index.ts"));
const md = renderMarkdown(conversation);
fs.writeFileSync(path.join(OUT_DIR, "out.md"), md);
t(`renderMarkdown → ${(md.length/1024).toFixed(1)} KB`, stamp() - mark);
mark = stamp();

// 6. PDF
const { renderPdf } = await import(proj("src/renderers/pdf/index.ts"));
const pdf = await renderPdf(conversation, {
  totalUnits: work.totalUnits,
  languages: langs,
  onProgress: () => {},
});
fs.writeFileSync(path.join(OUT_DIR, "out.pdf"), pdf);
t(`renderPdf → ${(pdf.length/1024).toFixed(1)} KB`, stamp() - mark);
mark = stamp();

// 7. DOCX
const { renderDocx } = await import(proj("src/renderers/docx/index.ts"));
const docx = await renderDocx(conversation, {
  totalUnits: work.totalUnits,
  languages: langs,
  onProgress: () => {},
});
fs.writeFileSync(path.join(OUT_DIR, "out.docx"), docx);
t(`renderDocx → ${(docx.length/1024).toFixed(1)} KB`, stamp() - mark);

console.log(`\nOutputs written to ${OUT_DIR}`);
