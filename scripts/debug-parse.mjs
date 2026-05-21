import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const raw = JSON.parse(fs.readFileSync("D:/tmp/LossLess_temp/chatgpt-stress.json", "utf8"));
function flattenActiveBranch(d) {
  const p = []; let c = d.current_node; const g = new Set();
  while (c && !g.has(c)) { g.add(c); const n = d.mapping[c]; if (!n) break; p.push(n); c = n.parent; }
  return p.reverse();
}
function extractText(c) {
  if (!c) return "";
  if (c.content_type === "text" && c.parts) return c.parts.map(p => typeof p === "string" ? p : (p?.text ?? "")).join("\n\n");
  if (c.content_type === "multimodal_text" && c.parts) return c.parts.map(p => { if (typeof p === "string") return p; if (p && typeof p === "object" && typeof p.text === "string") return p.text; return ""; }).filter(Boolean).join("\n\n");
  if (typeof c.text === "string") return c.text;
  return "";
}
const branch = flattenActiveBranch(raw);
for (const node of branch) {
  const m = node.message; if (!m) continue;
  if (m.metadata?.is_visually_hidden_from_conversation) continue;
  if (m.author.role === "system") continue;
  const text = extractText(m.content).trim();
  if (!text) continue;
  console.log(`--- ${m.author.role} message, ${text.length} chars ---`);
  console.log(`first 200: ${text.slice(0, 200)}`);
  const t0 = performance.now();
  const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));
  // Hard timeout via setTimeout fail-fast
  let done = false;
  const timer = setTimeout(() => {
    if (!done) { console.error("TIMEOUT — parser hung on this message"); process.exit(2); }
  }, 10_000);
  const blocks = parseMarkdown(text);
  done = true; clearTimeout(timer);
  console.log(`parsed in ${(performance.now()-t0).toFixed(0)}ms, ${blocks.length} blocks`);
}
