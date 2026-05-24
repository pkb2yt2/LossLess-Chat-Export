// AST → styled HTML for the PDF capture pipeline.
//
// The output HTML is styled to look like a clean document: similar to what
// Edge prints from ChatGPT, but without the chat UI chrome. Math is rendered
// via KaTeX (in-DOM). Code blocks are tokenized via Shiki. Tables, lists,
// blockquotes, images all become standard HTML elements.

import type {
  Block,
  Conversation,
  Inline,
  Message,
} from "../../ast/types";
import katex from "katex";
import katexCss from "katex/dist/katex.min.css?raw";
import { bundledLanguages, createHighlighter, type Highlighter } from "shiki";

let highlighterPromise: Promise<Highlighter> | null = null;

async function getHighlighter(langs: string[]): Promise<Highlighter> {
  const supported = langs.filter(l => l in bundledLanguages);
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: ["github-light"],
      langs: supported.length ? (supported as never[]) : (["text"] as never[]),
    });
  }
  const hl = await highlighterPromise;
  const loaded = new Set(hl.getLoadedLanguages());
  const need = supported.filter(l => !loaded.has(l as never));
  for (const l of need) {
    try {
      await hl.loadLanguage(l as never);
    } catch {
      // Unbundled or malformed grammar — code block will fall back to plain <pre>.
    }
  }
  return hl;
}

export async function conversationToHtml(conv: Conversation): Promise<string> {
  // Collect languages we'll need for syntax highlighting
  const langs = new Set<string>();
  const walkForLangs = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.type === "code") langs.add(normalizeLang(b.lang));
      else if (b.type === "list") for (const item of b.items) walkForLangs(item.children);
      else if (b.type === "blockquote") walkForLangs(b.children);
    }
  };
  for (const m of conv.messages) walkForLangs(m.blocks);

  const highlighter = await getHighlighter(Array.from(langs));

  const cssBlock = `<style>${baseCss}${katexCss}</style>`;

  const titleHtml = `<h1 class="doc-title">${escapeHtml(conv.title)}</h1>`;
  const metaBits: string[] = [];
  if (conv.platform) metaBits.push(conv.platform);
  if (conv.model) metaBits.push(conv.model);
  if (conv.createdAt) metaBits.push(conv.createdAt);
  const metaHtml = metaBits.length
    ? `<div class="doc-meta">${escapeHtml(metaBits.join("  ·  "))}</div>`
    : "";
  const urlHtml = conv.url
    ? `<div class="doc-url"><a href="${escapeHtml(conv.url)}">${escapeHtml(conv.url)}</a></div>`
    : "";

  const messagesHtml = conv.messages.map(m => messageToHtml(m, highlighter)).join("\n");

  return `${cssBlock}${titleHtml}${metaHtml}${urlHtml}${messagesHtml}`;
}

function messageToHtml(m: Message, highlighter: Highlighter): string {
  const label = m.role === "user" ? "User"
              : m.role === "assistant" ? "Assistant"
              : m.role === "tool" ? "Tool" : "System";
  const blocksHtml = m.blocks.map(b => blockToHtml(b, highlighter)).join("\n");
  return `<h2 class="msg-role role-${m.role}">${label}</h2>${blocksHtml}`;
}

function blockToHtml(b: Block, highlighter: Highlighter): string {
  switch (b.type) {
    case "heading":
      return `<h${b.level}>${inlinesToHtml(b.children)}</h${b.level}>`;
    case "paragraph":
      return `<p>${inlinesToHtml(b.children)}</p>`;
    case "hr":
      return `<hr/>`;
    case "list": {
      const tag = b.ordered ? "ol" : "ul";
      const start = b.ordered && b.start && b.start !== 1 ? ` start="${b.start}"` : "";
      const items = b.items.map(item => {
        const itemHtml = item.children.map(c => blockToHtml(c, highlighter)).join("");
        return `<li>${itemHtml}</li>`;
      }).join("");
      return `<${tag}${start}>${items}</${tag}>`;
    }
    case "blockquote": {
      const inner = b.children.map(c => blockToHtml(c, highlighter)).join("");
      return `<blockquote>${inner}</blockquote>`;
    }
    case "code": {
      const lang = normalizeLang(b.lang);
      if (!(lang in bundledLanguages)) {
        return `<pre><code>${escapeHtml(b.source)}</code></pre>`;
      }
      try {
        const html = highlighter.codeToHtml(b.source, {
          lang: lang as never,
          theme: "github-light",
        });
        return html;
      } catch {
        return `<pre><code>${escapeHtml(b.source)}</code></pre>`;
      }
    }
    case "math": {
      try {
        return `<div class="math-block">${katex.renderToString(b.tex, {
          displayMode: true,
          throwOnError: false,
          strict: false,
          output: "html",
        })}</div>`;
      } catch {
        return `<pre>${escapeHtml(b.tex)}</pre>`;
      }
    }
    case "table": {
      const aligns = b.alignments.map(a =>
        a === "center" ? "center" : a === "right" ? "right" : "left"
      );
      const header = `<thead><tr>${b.header
        .map((c, i) => `<th style="text-align:${aligns[i] ?? "left"}">${inlinesToHtml(c.children)}</th>`)
        .join("")}</tr></thead>`;
      const body = `<tbody>${b.rows
        .map(row =>
          `<tr>${row
            .map((c, i) => `<td style="text-align:${aligns[i] ?? "left"}">${inlinesToHtml(c.children)}</td>`)
            .join("")}</tr>`
        )
        .join("")}</tbody>`;
      return `<table>${header}${body}</table>`;
    }
    case "image":
      return `<p><img alt="${escapeHtml(b.alt)}" src="${escapeHtml(b.src)}"/></p>`;
    case "mermaid":
      return `<pre class="mermaid-source"><code>${escapeHtml(b.source)}</code></pre>`;
    case "citation":
      return `<p class="citation"><a href="${escapeHtml(b.url)}">${escapeHtml(b.title)}</a>${b.snippet ? ` — ${escapeHtml(b.snippet)}` : ""}</p>`;
  }
}

function inlinesToHtml(inlines: Inline[]): string {
  return inlines.map(inlineToHtml).join("");
}

function inlineToHtml(n: Inline): string {
  switch (n.type) {
    case "text": return escapeHtml(n.value);
    case "bold": return `<strong>${inlinesToHtml(n.children)}</strong>`;
    case "italic": return `<em>${inlinesToHtml(n.children)}</em>`;
    case "strike": return `<s>${inlinesToHtml(n.children)}</s>`;
    case "code": return `<code>${escapeHtml(n.value)}</code>`;
    case "link": return `<a href="${escapeHtml(n.href)}">${inlinesToHtml(n.children)}</a>`;
    case "math-inline":
      try {
        return katex.renderToString(n.tex, {
          displayMode: false,
          throwOnError: false,
          strict: false,
          output: "html",
        });
      } catch {
        return `<code>${escapeHtml(n.tex)}</code>`;
      }
    case "br": return `<br/>`;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeLang(lang: string): string {
  if (!lang) return "text";
  const l = lang.toLowerCase();
  const aliases: Record<string, string> = {
    "js": "javascript", "ts": "typescript", "py": "python",
    "rb": "ruby", "cs": "csharp", "sh": "bash", "shell": "bash",
    "yml": "yaml", "md": "markdown", "c++": "cpp", "h": "c", "hpp": "cpp",
  };
  return aliases[l] ?? l;
}

// Core CSS — kept minimal, similar to ChatGPT's print style.
const baseCss = `
  * { box-sizing: border-box; }
  h1.doc-title { font-size: 28px; font-weight: 700; margin: 0 0 6px; letter-spacing: -0.01em; }
  .doc-meta { color: #666; font-style: italic; font-size: 12px; margin-bottom: 4px; }
  .doc-url { font-size: 12px; margin-bottom: 18px; }
  .doc-url a { color: #1a73e8; word-break: break-all; }
  h2.msg-role { font-size: 22px; font-weight: 700; margin: 28px 0 12px; letter-spacing: -0.01em; }
  h1 { font-size: 24px; font-weight: 700; margin: 22px 0 10px; }
  h2 { font-size: 20px; font-weight: 700; margin: 20px 0 10px; }
  h3 { font-size: 17px; font-weight: 700; margin: 18px 0 8px; }
  h4 { font-size: 15px; font-weight: 700; margin: 16px 0 6px; }
  h5 { font-size: 13px; font-weight: 700; margin: 14px 0 6px; }
  h6 { font-size: 12px; font-weight: 700; margin: 12px 0 6px; }
  p { margin: 8px 0; }
  hr { border: 0; border-top: 1px solid #ddd; margin: 18px 0; }
  a { color: #1a73e8; }
  strong { font-weight: 700; }
  em { font-style: italic; }
  s, del { text-decoration: line-through; }
  ul, ol { margin: 8px 0; padding-left: 28px; }
  li { margin: 4px 0; }
  blockquote {
    margin: 10px 0;
    padding: 6px 12px;
    border-left: 3px solid #ccc;
    background: #f7f7f7;
    color: #333;
  }
  blockquote blockquote { margin: 6px 0; }
  table {
    border-collapse: collapse;
    margin: 10px 0;
    width: 100%;
    font-size: 13px;
  }
  th, td {
    border: 1px solid #ddd;
    padding: 6px 10px;
    vertical-align: top;
  }
  th { background: #f0f0f0; font-weight: 700; }
  code {
    font-family: "JetBrains Mono", "Cascadia Code", Consolas, "SF Mono", monospace;
    font-size: 0.9em;
    background: #f6f8fa;
    padding: 1px 4px;
    border-radius: 3px;
    color: #b32d5d;
  }
  pre {
    background: #f6f8fa;
    border-radius: 4px;
    padding: 12px;
    overflow-x: auto;
    font-size: 12px;
    line-height: 1.45;
    margin: 10px 0;
    white-space: pre-wrap;
    word-wrap: break-word;
  }
  pre code {
    background: transparent;
    padding: 0;
    color: inherit;
    font-size: inherit;
  }
  .math-block {
    margin: 16px 0;
    text-align: center;
    overflow: visible;
  }
  .citation {
    color: #555;
    font-size: 12px;
  }
  img { max-width: 100%; height: auto; }
  /* Shiki's github-light theme classes are already inline in the highlighted HTML; no overrides needed. */
`;
