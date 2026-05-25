// Local test harness: parse the saved HTML, build the same AST the extension
// would produce, run it through the renderers, and save outputs to a target
// folder. Lets me iterate on rendering fixes without reloading the extension.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const proj = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const HTML_FILE = process.argv[2] || "D:/tmp/LossLess_temp/Document Export Stress Test.html";
const OUT_DIR = process.argv[3] || "D:/tmp/LossLess_temp/harness";
fs.mkdirSync(OUT_DIR, { recursive: true });

// Polyfill DOMParser globally so math-render can use it.
const polyfillDom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = polyfillDom.window.DOMParser;
globalThis.document = polyfillDom.window.document;
globalThis.window = polyfillDom.window;
globalThis.Node = polyfillDom.window.Node;
globalThis.Element = polyfillDom.window.Element;

// Now import the actual renderers and AST types from the project.
const { renderPdf } = await import(proj("src/renderers/pdf/index.ts"));
const { renderMarkdown } = await import(proj("src/renderers/markdown/index.ts"));
const { parseMarkdown } = await import(proj("src/lib/markdown-parser.ts"));
const { measureConversation, languagesInConversation } = await import(proj("src/lib/work-units.ts"));

// --- HTML → markdown via custom DOM walker (mimicking the content script) ---
// We extract assistant + user message content, looking for KaTeX wrappers to
// recover original LaTeX from the annotation node.

const html = fs.readFileSync(HTML_FILE, "utf8");
const dom = new JSDOM(html);
const doc = dom.window.document;

function walkBlocks(root) {
  // For each direct child of the assistant message body, produce a markdown
  // string. The DOM here mirrors ChatGPT's rendered output (h1-h6, p, ul, ol,
  // pre/code, blockquote, table, katex spans, etc.).
  const parts = [];
  for (const node of root.childNodes) {
    const md = nodeToMarkdown(node, 0);
    if (md && md.trim()) parts.push(md);
  }
  return parts.join("\n\n");
}

function nodeToMarkdown(node, depth) {
  if (node.nodeType === 3) {
    return node.nodeValue ?? "";
  }
  if (node.nodeType !== 1) return "";
  const el = node;
  const tag = el.tagName.toLowerCase();

  // KaTeX math: recover LaTeX from <annotation encoding="application/x-tex">
  if (el.classList?.contains("katex")) {
    const ann = el.querySelector("annotation[encoding='application/x-tex']");
    const tex = ann ? ann.textContent : el.textContent;
    const isBlock = el.classList.contains("katex-display") ||
                    el.closest(".katex-display") !== null;
    return isBlock ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
  }
  if (tag === "math") {
    const ann = el.querySelector("annotation[encoding='application/x-tex']");
    if (ann) return `$${ann.textContent}$`;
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
    case "strong":
    case "b": return `**${inline(el)}**`;
    case "em":
    case "i": return `*${inline(el)}*`;
    case "s":
    case "strike":
    case "del": return `~~${inline(el)}~~`;
    case "code":
      if (el.parentElement?.tagName.toLowerCase() === "pre") {
        return el.textContent ?? "";
      }
      return `\`${el.textContent}\``;
    case "pre": {
      // Find the inner code element + its language class
      const codeEl = el.querySelector("code");
      const langClass = (codeEl?.className.match(/language-(\S+)/) ?? [])[1] ?? "";
      const text = codeEl ? codeEl.textContent : el.textContent;
      return `\n\n\`\`\`${langClass}\n${text}\n\`\`\`\n\n`;
    }
    case "a": {
      const href = el.getAttribute("href") ?? "#";
      return `[${inline(el)}](${href})`;
    }
    case "ul":
    case "ol": {
      const ordered = tag === "ol";
      const items = [];
      let idx = 1;
      for (const li of el.children) {
        if (li.tagName.toLowerCase() !== "li") continue;
        const marker = ordered ? `${idx}.` : "-";
        const lines = liToMarkdown(li, depth + 1).split("\n");
        const indent = "  ".repeat(depth);
        items.push(`${indent}${marker} ${lines[0]}`);
        for (let j = 1; j < lines.length; j++) {
          if (lines[j].trim()) items.push(`${indent}  ${lines[j]}`);
        }
        idx++;
      }
      return items.join("\n") + "\n";
    }
    case "blockquote": {
      const inner = walkBlocks(el).split("\n").map(l => `> ${l}`).join("\n");
      return `${inner}\n`;
    }
    case "table": return tableToMarkdown(el);
    case "thead":
    case "tbody":
    case "tr":
    case "td":
    case "th":
      return walkBlocks(el);
    case "img": {
      const alt = el.getAttribute("alt") ?? "";
      const src = el.getAttribute("src") ?? "";
      return `![${alt}](${src})`;
    }
    default:
      // div, span, article, etc. — recurse
      return walkBlocks(el);
  }
}

function inline(el) {
  let out = "";
  for (const c of el.childNodes) out += nodeToMarkdown(c, 0);
  return out.replace(/\s+/g, " ").trim();
}

function liToMarkdown(li, depth) {
  let out = "";
  for (const child of li.childNodes) {
    out += nodeToMarkdown(child, depth);
  }
  return out.trim();
}

function tableToMarkdown(table) {
  const rows = [];
  const headerCells = [];
  const alignments = [];

  const thead = table.querySelector("thead");
  if (thead) {
    for (const tr of thead.querySelectorAll("tr")) {
      for (const th of tr.querySelectorAll("th,td")) {
        headerCells.push(inline(th));
        const al = th.getAttribute("style") ?? "";
        if (/text-align:\s*center/i.test(al)) alignments.push("center");
        else if (/text-align:\s*right/i.test(al)) alignments.push("right");
        else alignments.push("left");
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
  if (headerCells.length === 0 && rows.length) {
    headerCells.push(...rows.shift());
  }
  while (alignments.length < headerCells.length) alignments.push("left");
  const sep = alignments.map(a => a === "center" ? ":---:" : a === "right" ? "---:" : ":---");
  const out = [];
  out.push("| " + headerCells.join(" | ") + " |");
  out.push("| " + sep.join(" | ") + " |");
  for (const row of rows) out.push("| " + row.join(" | ") + " |");
  return "\n\n" + out.join("\n") + "\n\n";
}

// Pull the user + assistant messages out
function findMessageBody(role) {
  const el = doc.querySelector(`[data-message-author-role="${role}"]`);
  if (!el) return null;
  // The actual prose lives in the message's content div — search for the
  // markdown-body-like container.
  return el;
}

const userBody = findMessageBody("user");
const assistantBody = findMessageBody("assistant");

function buildMessageMarkdown(body) {
  if (!body) return "";
  return walkBlocks(body);
}

const userMd = buildMessageMarkdown(userBody);
const assistantMd = buildMessageMarkdown(assistantBody);

// Build the Conversation
const conversation = {
  title: "Document Export Stress Test",
  platform: "chatgpt",
  model: "gpt-5-thinking",
  createdAt: new Date().toISOString(),
  url: "https://chatgpt.com/c/test-harness",
  messages: [
    { id: "u1", role: "user", blocks: parseMarkdown(userMd) },
    { id: "a1", role: "assistant", blocks: parseMarkdown(assistantMd) },
  ],
};

// Save the AST + markdown for inspection
fs.writeFileSync(path.join(OUT_DIR, "user.md"), userMd);
fs.writeFileSync(path.join(OUT_DIR, "assistant.md"), assistantMd);
fs.writeFileSync(path.join(OUT_DIR, "conversation.json"), JSON.stringify(conversation, null, 2));

// Stats
const work = measureConversation(conversation);
const langs = languagesInConversation(conversation);
console.log(`[harness] user blocks: ${conversation.messages[0].blocks.length}`);
console.log(`[harness] assistant blocks: ${conversation.messages[1].blocks.length}`);
console.log(`[harness] work units: ${work.totalUnits.toFixed(0)}`);
console.log(`[harness] code bytes: ${work.codeBytes}`);
console.log(`[harness] math count: ${work.mathCount}`);
console.log(`[harness] languages: ${langs.join(", ")}`);

// Render markdown
const md = renderMarkdown(conversation);
fs.writeFileSync(path.join(OUT_DIR, "output.md"), md);
console.log(`[harness] wrote output.md (${md.length} bytes)`);

// Render PDF
const t0 = Date.now();
const pdfBytes = await renderPdf(conversation, {
  totalUnits: work.totalUnits,
  languages: langs,
  onProgress: () => { /* quiet */ },
});
const t1 = Date.now();
fs.writeFileSync(path.join(OUT_DIR, "output.pdf"), pdfBytes);
console.log(`[harness] wrote output.pdf (${pdfBytes.length} bytes) in ${t1 - t0}ms`);
