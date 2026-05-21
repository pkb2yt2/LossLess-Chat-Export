// Benchmark: measure each stage of the PDF/DOCX export for a given HTML file.
// Identifies where time is actually being spent.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const HTML_FILE = process.argv[2] || "D:/tmp/LossLess_temp/BIg_Page_Stress_test.html";
const OUT_DIR = "D:/tmp/LossLess_temp/bench";
fs.mkdirSync(OUT_DIR, { recursive: true });

const baseDom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = baseDom.window.DOMParser;
globalThis.document = baseDom.window.document;
globalThis.window = baseDom.window;
globalThis.Node = baseDom.window.Node;
globalThis.Element = baseDom.window.Element;

const t = (label, ms) => console.log(`  [${ms.toFixed(0).padStart(6)} ms]  ${label}`);
const stamp = () => performance.now();

let mark = stamp();

// 1. Read HTML
const html = fs.readFileSync(HTML_FILE, "utf8");
t("read HTML", stamp() - mark); mark = stamp();
console.log(`  file size: ${(html.length / 1024).toFixed(0)} KB`);

// 2. Parse with jsdom
const dom = new JSDOM(html);
const doc = dom.window.document;
t("parse HTML (jsdom)", stamp() - mark); mark = stamp();

// 3. Extract messages → markdown
function nodeToMarkdown(node, depth) {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType !== 1) return "";
  const el = node;
  const tag = el.tagName.toLowerCase();
  if (el.classList?.contains("katex")) {
    const ann = el.querySelector("annotation[encoding='application/x-tex']");
    const tex = ann ? ann.textContent : el.textContent;
    const isBlock = el.classList.contains("katex-display") ||
                    el.closest(".katex-display") !== null;
    return isBlock ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
  }
  switch (tag) {
    case "h1": return `# ${inline(el)}\n`;
    case "h2": return `## ${inline(el)}\n`;
    case "h3": return `### ${inline(el)}\n`;
    case "h4": return `#### ${inline(el)}\n`;
    case "h5": return `##### ${inline(el)}\n`;
    case "h6": return `###### ${inline(el)}\n`;
    case "p": return `${inline(el)}\n`;
    case "br": return "\n";
    case "hr": return "\n---\n";
    case "strong": case "b": return `**${inline(el)}**`;
    case "em": case "i": return `*${inline(el)}*`;
    case "s": case "strike": case "del": return `~~${inline(el)}~~`;
    case "code":
      if (el.parentElement?.tagName.toLowerCase() === "pre") return el.textContent ?? "";
      return `\`${el.textContent}\``;
    case "pre": {
      const codeEl = el.querySelector("code");
      const langClass = (codeEl?.className.match(/language-(\S+)/) ?? [])[1] ?? "";
      const text = codeEl ? codeEl.textContent : el.textContent;
      return `\n\n\`\`\`${langClass}\n${text}\n\`\`\`\n\n`;
    }
    case "a": return `[${inline(el)}](${el.getAttribute("href") ?? "#"})`;
    case "ul": case "ol": {
      const ordered = tag === "ol";
      const items = [];
      let idx = 1;
      for (const li of el.children) {
        if (li.tagName.toLowerCase() !== "li") continue;
        const marker = ordered ? `${idx}.` : "-";
        const lines = liToMd(li, depth + 1).split("\n");
        const indent = "  ".repeat(depth);
        items.push(`${indent}${marker} ${lines[0]}`);
        for (let j = 1; j < lines.length; j++) if (lines[j].trim()) items.push(`${indent}  ${lines[j]}`);
        idx++;
      }
      return items.join("\n") + "\n";
    }
    case "blockquote": {
      const inner = walkBlocks(el).split("\n").map(l => `> ${l}`).join("\n");
      return `${inner}\n`;
    }
    case "table": return tableToMd(el);
    case "thead": case "tbody": case "tr": case "td": case "th": return walkBlocks(el);
    case "img": return `![${el.getAttribute("alt") ?? ""}](${el.getAttribute("src") ?? ""})`;
    default: return walkBlocks(el);
  }
}
function walkBlocks(root) {
  const parts = [];
  for (const node of root.childNodes) {
    const md = nodeToMarkdown(node, 0);
    if (md && md.trim()) parts.push(md);
  }
  return parts.join("\n\n");
}
function inline(el) {
  let out = "";
  for (const c of el.childNodes) out += nodeToMarkdown(c, 0);
  return out.replace(/\s+/g, " ").trim();
}
function liToMd(li, depth) {
  let out = "";
  for (const child of li.childNodes) out += nodeToMarkdown(child, depth);
  return out.trim();
}
function tableToMd(table) {
  const rows = [];
  const headerCells = [];
  const aligns = [];
  const thead = table.querySelector("thead");
  if (thead) {
    for (const tr of thead.querySelectorAll("tr")) {
      for (const th of tr.querySelectorAll("th,td")) {
        headerCells.push(inline(th));
        const al = th.getAttribute("style") ?? "";
        aligns.push(/center/i.test(al) ? "center" : /right/i.test(al) ? "right" : "left");
      }
    }
  }
  const tbody = table.querySelector("tbody") ?? table;
  for (const tr of tbody.querySelectorAll("tr")) {
    if (tr.parentElement?.tagName?.toLowerCase() === "thead") continue;
    const cells = [];
    for (const td of tr.querySelectorAll("td,th")) cells.push(inline(td));
    if (cells.length) rows.push(cells);
  }
  if (headerCells.length === 0 && rows.length) headerCells.push(...rows.shift());
  while (aligns.length < headerCells.length) aligns.push("left");
  const sep = aligns.map(a => a === "center" ? ":---:" : a === "right" ? "---:" : ":---");
  const out = ["| " + headerCells.join(" | ") + " |", "| " + sep.join(" | ") + " |"];
  for (const row of rows) out.push("| " + row.join(" | ") + " |");
  return "\n\n" + out.join("\n") + "\n\n";
}

// Collect ALL messages (chat may have many turns)
const messageEls = Array.from(doc.querySelectorAll(`[data-message-author-role]`));
const userMds = [];
const assistantMds = [];
for (const el of messageEls) {
  const role = el.getAttribute("data-message-author-role");
  const md = walkBlocks(el);
  if (!md.trim()) continue;
  if (role === "user") userMds.push(md);
  else if (role === "assistant") assistantMds.push(md);
}
const userMd = userMds.join("\n\n");
const assistantMd = assistantMds.join("\n\n");
console.log(`  message turns: ${messageEls.length} (${userMds.length} user, ${assistantMds.length} assistant)`);
t("DOM → markdown extraction", stamp() - mark); mark = stamp();

console.log(`  user markdown: ${(userMd.length / 1024).toFixed(1)} KB`);
console.log(`  assistant markdown: ${(assistantMd.length / 1024).toFixed(1)} KB`);

// 4. Parse markdown → AST
const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));
const userBlocks = parseMarkdown(userMd);
const assistantBlocks = parseMarkdown(assistantMd);
t("parse markdown → AST", stamp() - mark); mark = stamp();
console.log(`  user blocks: ${userBlocks.length}`);
console.log(`  assistant blocks: ${assistantBlocks.length}`);

const conversation = {
  title: "Big Page Stress Test",
  platform: "chatgpt",
  model: "gpt-5-thinking",
  createdAt: new Date().toISOString(),
  url: "https://chatgpt.com/c/bench",
  messages: [
    { id: "u1", role: "user", blocks: userBlocks },
    { id: "a1", role: "assistant", blocks: assistantBlocks },
  ],
};

// 5. Measure conversation
const { measureConversation, languagesInConversation } = await import(proj("src/lib/work-units.ts"));
const work = measureConversation(conversation);
const langs = languagesInConversation(conversation);
t("measure conversation", stamp() - mark); mark = stamp();
console.log(`  blocks: ${work.blocks}, codeBytes: ${work.codeBytes}, math: ${work.mathCount}, units: ${work.totalUnits.toFixed(0)}`);
console.log(`  languages: ${langs.join(", ") || "(none)"}`);

// 6. Render Markdown (sanity)
const { renderMarkdown } = await import(proj("src/renderers/markdown/index.ts"));
const md = renderMarkdown(conversation);
fs.writeFileSync(path.join(OUT_DIR, "out.md"), md);
t("renderMarkdown", stamp() - mark); mark = stamp();

// 7. Render PDF (the main test)
const { renderPdf } = await import(proj("src/renderers/pdf/index.ts"));
const pdfStart = stamp();
const pdf = await renderPdf(conversation, {
  totalUnits: work.totalUnits,
  languages: langs,
  onProgress: () => {},
});
const pdfMs = stamp() - pdfStart;
fs.writeFileSync(path.join(OUT_DIR, "out.pdf"), pdf);
t(`renderPdf (${(pdf.length / 1024).toFixed(0)} KB output)`, pdfMs);
mark = stamp();

// 8. Render DOCX
const { renderDocx } = await import(proj("src/renderers/docx/index.ts"));
const docxStart = stamp();
const docx = await renderDocx(conversation, {
  totalUnits: work.totalUnits,
  languages: langs,
  onProgress: () => {},
});
const docxMs = stamp() - docxStart;
fs.writeFileSync(path.join(OUT_DIR, "out.docx"), docx);
t(`renderDocx (${(docx.length / 1024).toFixed(0)} KB output)`, docxMs);

console.log("\n--- summary ---");
console.log(`  PDF total: ${pdfMs.toFixed(0)} ms`);
console.log(`  DOCX total: ${docxMs.toFixed(0)} ms`);
