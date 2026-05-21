// Estimate the rendering cost of a conversation as a single number ("units").
// Used by the progress bar so ETA reflects actual remaining work, not stage.
//
// Weights are calibrated to roughly track wall-clock cost in the renderers:
//   • paragraph        ~ 1 unit
//   • heading / hr     ~ 0.5
//   • list item        ~ 1 per item + child cost
//   • blockquote       ~ child cost
//   • code block       ~ 5 + 0.05 * source.length  (shiki dominates)
//   • math (block)     ~ 8                          (temml + mathml2omml + layout)
//   • table            ~ 2 + rows.length
//   • image            ~ 1
//   • mermaid          ~ 3

import type { Block, Conversation, Inline } from "../ast/types";

export interface WorkBreakdown {
  totalUnits: number;
  blocks: number;       // raw block count for telemetry
  codeBytes: number;    // sum of code-block source lengths (drives shiki load)
  mathCount: number;    // count of math blocks
  messages: number;     // total messages (drives "Message X of Y")
  headings: number;     // total heading blocks (any level)
  estPages: number;     // pre-render page estimate; replaced by real count for PDF
}

// Calibrated against real PDF exports: roughly 30 work units fit on an A4 page
// of mixed prose+code+math content. Off by ±20% on extreme docs (all-code or
// all-paragraph), which is fine for an up-front estimate.
const UNITS_PER_PAGE = 30;

export function measureConversation(conv: Conversation): WorkBreakdown {
  let units = 1; // small constant for header/metadata rendering
  let blocks = 0;
  let codeBytes = 0;
  let mathCount = 0;
  let headings = 0;
  for (const message of conv.messages) {
    units += 1.5; // role heading + spacing
    for (const block of message.blocks) {
      const w = measureBlock(block);
      units += w.totalUnits;
      blocks += w.blocks;
      codeBytes += w.codeBytes;
      mathCount += w.mathCount;
      headings += countHeadings(block);
    }
  }
  const totalUnits = Math.max(1, units);
  return {
    totalUnits,
    blocks,
    codeBytes,
    mathCount,
    messages: conv.messages.length,
    headings,
    estPages: Math.max(1, Math.ceil(totalUnits / UNITS_PER_PAGE)),
  };
}

function countHeadings(b: Block): number {
  switch (b.type) {
    case "heading": return 1;
    case "list": {
      let n = 0;
      for (const item of b.items) for (const c of item.children) n += countHeadings(c);
      return n;
    }
    case "blockquote": {
      let n = 0;
      for (const c of b.children) n += countHeadings(c);
      return n;
    }
    default: return 0;
  }
}

interface BlockMeasure {
  totalUnits: number;
  blocks: number;
  codeBytes: number;
  mathCount: number;
}

function measureBlock(b: Block): BlockMeasure {
  switch (b.type) {
    case "paragraph":
      return { totalUnits: 1, blocks: 1, codeBytes: 0, mathCount: 0 };
    case "heading":
      return { totalUnits: 0.6, blocks: 1, codeBytes: 0, mathCount: 0 };
    case "hr":
      return { totalUnits: 0.3, blocks: 1, codeBytes: 0, mathCount: 0 };
    case "list": {
      let totalUnits = 0.5;
      let blocks = 1;
      let codeBytes = 0;
      let mathCount = 0;
      for (const item of b.items) {
        totalUnits += 0.6;
        for (const child of item.children) {
          const c = measureBlock(child);
          totalUnits += c.totalUnits;
          blocks += c.blocks;
          codeBytes += c.codeBytes;
          mathCount += c.mathCount;
        }
      }
      return { totalUnits, blocks, codeBytes, mathCount };
    }
    case "blockquote": {
      let totalUnits = 0.4;
      let blocks = 1;
      let codeBytes = 0;
      let mathCount = 0;
      for (const child of b.children) {
        const c = measureBlock(child);
        totalUnits += c.totalUnits;
        blocks += c.blocks;
        codeBytes += c.codeBytes;
        mathCount += c.mathCount;
      }
      return { totalUnits, blocks, codeBytes, mathCount };
    }
    case "code":
      return {
        totalUnits: 5 + b.source.length * 0.05,
        blocks: 1,
        codeBytes: b.source.length,
        mathCount: 0,
      };
    case "math":
      return { totalUnits: 8, blocks: 1, codeBytes: 0, mathCount: 1 };
    case "table":
      return {
        totalUnits: 2 + b.rows.length,
        blocks: 1,
        codeBytes: 0,
        mathCount: 0,
      };
    case "image":
      return { totalUnits: 1, blocks: 1, codeBytes: 0, mathCount: 0 };
    case "mermaid":
      return { totalUnits: 3, blocks: 1, codeBytes: 0, mathCount: 0 };
    case "citation":
      return { totalUnits: 0.5, blocks: 1, codeBytes: 0, mathCount: 0 };
  }
  // unreachable
  return { totalUnits: 0, blocks: 0, codeBytes: 0, mathCount: 0 };
}

// blocks → list of languages so highlighter only loads what we need
export function languagesInConversation(conv: Conversation): string[] {
  const set = new Set<string>();
  for (const m of conv.messages) {
    walk(m.blocks, set);
  }
  return Array.from(set);
}

function walk(blocks: Block[], out: Set<string>): void {
  for (const b of blocks) {
    if (b.type === "code") out.add(normalizeLang(b.lang));
    else if (b.type === "list") for (const i of b.items) walk(i.children, out);
    else if (b.type === "blockquote") walk(b.children, out);
  }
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

// `Inline` walker isn't needed for measurement; inline text contributes via paragraph weight.
// Kept for completeness if we ever weight long paragraphs separately:
export function inlineLength(inlines: Inline[]): number {
  let n = 0;
  for (const i of inlines) {
    switch (i.type) {
      case "text": n += i.value.length; break;
      case "bold":
      case "italic":
      case "strike":
      case "link": n += inlineLength(i.children); break;
      case "code": n += i.value.length; break;
      case "math-inline": n += i.tex.length; break;
      case "br": n += 1; break;
    }
  }
  return n;
}
