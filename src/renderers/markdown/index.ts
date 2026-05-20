// AST → Markdown renderer. Round-trips the AST to clean GFM.

import type {
  Block,
  Conversation,
  Inline,
  ListBlock,
  Message,
  TableBlock,
} from "../../ast/types";

export function renderMarkdown(conv: Conversation): string {
  const out: string[] = [];
  out.push(`# ${conv.title}`);
  out.push("");
  const meta: string[] = [];
  if (conv.platform) meta.push(`Platform: ${conv.platform}`);
  if (conv.model) meta.push(`Model: ${conv.model}`);
  if (conv.createdAt) meta.push(`Created: ${conv.createdAt}`);
  if (conv.url) meta.push(`URL: ${conv.url}`);
  if (meta.length) {
    out.push(meta.map(m => `> ${m}`).join("\n"));
    out.push("");
  }

  for (const message of conv.messages) {
    out.push(`## ${roleLabel(message.role)}`);
    if (message.createdAt) out.push(`*${message.createdAt}*`);
    out.push("");
    out.push(renderBlocks(message.blocks, 0));
    out.push("");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function roleLabel(role: Message["role"]): string {
  switch (role) {
    case "user": return "User";
    case "assistant": return "Assistant";
    case "tool": return "Tool";
    case "system": return "System";
  }
}

function renderBlocks(blocks: Block[], depth: number): string {
  return blocks.map(b => renderBlock(b, depth)).join("\n\n");
}

function renderBlock(block: Block, depth: number): string {
  switch (block.type) {
    case "heading":
      return "#".repeat(block.level) + " " + renderInline(block.children);
    case "paragraph":
      return renderInline(block.children);
    case "list":
      return renderList(block, depth);
    case "blockquote":
      return renderBlocks(block.children, depth).split("\n").map(l => `> ${l}`).join("\n");
    case "code":
      return "```" + (block.lang || "") + "\n" + block.source + "\n```";
    case "math":
      return "$$\n" + block.tex + "\n$$";
    case "table":
      return renderTable(block);
    case "image":
      return `![${escapeMd(block.alt)}](${block.src})`;
    case "mermaid":
      return "```mermaid\n" + block.source + "\n```";
    case "hr":
      return "---";
    case "citation":
      return `> [${escapeMd(block.title)}](${block.url})${block.snippet ? `\n> ${escapeMd(block.snippet)}` : ""}`;
  }
}

function renderList(list: ListBlock, depth: number): string {
  const indent = "  ".repeat(depth);
  return list.items
    .map((item, idx) => {
      const marker = list.ordered ? `${(list.start ?? 1) + idx}.` : "-";
      const body = renderBlocks(item.children, depth + 1);
      const [first, ...rest] = body.split("\n");
      const continuation = rest.map(line => `${indent}  ${line}`).join("\n");
      return `${indent}${marker} ${first}${continuation ? "\n" + continuation : ""}`;
    })
    .join("\n");
}

function renderTable(table: TableBlock): string {
  const headerLine = "| " + table.header.map(c => renderInline(c.children)).join(" | ") + " |";
  const sepLine =
    "| " +
    table.alignments
      .map(a => {
        switch (a) {
          case "left": return ":---";
          case "right": return "---:";
          case "center": return ":---:";
          default: return "---";
        }
      })
      .join(" | ") +
    " |";
  const rows = table.rows.map(
    row => "| " + row.map(c => renderInline(c.children)).join(" | ") + " |"
  );
  return [headerLine, sepLine, ...rows].join("\n");
}

function renderInline(inlines: Inline[]): string {
  return inlines.map(renderInlineOne).join("");
}

function renderInlineOne(n: Inline): string {
  switch (n.type) {
    case "text": return n.value;
    case "bold": return "**" + renderInline(n.children) + "**";
    case "italic": return "*" + renderInline(n.children) + "*";
    case "strike": return "~~" + renderInline(n.children) + "~~";
    case "code": return "`" + n.value + "`";
    case "link": return `[${renderInline(n.children)}](${n.href})`;
    case "math-inline": return `$${n.tex}$`;
    case "br": return "  \n";
  }
}

function escapeMd(s: string): string {
  return s.replace(/([\\`*_{}[\]()#+\-.!|>])/g, "\\$1");
}
