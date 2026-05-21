// AST → DOCX renderer. Everything stays editable:
//   • Math: real OMML equations (editable in Word's equation editor)
//   • Code: colored TextRuns (selectable, copyable, editable)
//   • Tables: real Word tables (with header repeat, alignment)
//   • Images: native embedded images
//   • Mermaid: source code preserved as a code block

import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  AlignmentType,
  Table,
  TableRow,
  TableCell,
  WidthType,
  BorderStyle,
  ImageRun,
  ExternalHyperlink,
  ShadingType,
  TableLayoutType,
} from "docx";
import type {
  Block,
  Conversation,
  Inline,
  ListBlock,
  Message,
  TableBlock,
} from "../../ast/types";
import { blockMathParagraph, texToOmmlComponent } from "./math";
import { codeBlockToParagraphsSync, pretokenizeCodeBlocks } from "./code";

export interface RenderOptions {
  onProgress?: (completedUnits: number) => void;
  onStep?: (delta: {
    messageIndex?: number;
    totalMessages?: number;
    currentRole?: string;
    pageIndex?: number;
    totalPages?: number;
  }) => void;
  totalUnits?: number;
  totalMessages?: number;
  estPages?: number;
  languages?: string[];
}

function* iterCodeBlocks(blocks: Block[]): Generator<Block & { type: "code" }> {
  for (const b of blocks) {
    if (b.type === "code") yield b as Block & { type: "code" };
    else if (b.type === "list") {
      for (const item of b.items) yield* iterCodeBlocks(item.children);
    } else if (b.type === "blockquote") {
      yield* iterCodeBlocks(b.children);
    }
  }
}

function walkMath(blocks: Block[], visit: (tex: string, displayMode: boolean) => void): void {
  for (const b of blocks) {
    if (b.type === "math") visit(b.tex, true);
    else if (b.type === "paragraph") walkInlineMath(b.children, visit);
    else if (b.type === "heading") walkInlineMath(b.children, visit);
    else if (b.type === "list") { for (const it of b.items) walkMath(it.children, visit); }
    else if (b.type === "blockquote") walkMath(b.children, visit);
    else if (b.type === "table") {
      for (const c of b.header) walkInlineMath(c.children, visit);
      for (const row of b.rows) for (const c of row) walkInlineMath(c.children, visit);
    }
  }
}

function walkInlineMath(inlines: Inline[], visit: (tex: string, displayMode: boolean) => void): void {
  for (const n of inlines) {
    if (n.type === "math-inline") visit(n.tex, false);
    else if ("children" in n) walkInlineMath(n.children, visit);
  }
}

function blockUnits(b: Block): number {
  switch (b.type) {
    case "paragraph": return 1;
    case "heading": return 0.6;
    case "hr": return 0.3;
    case "code": return 5 + b.source.length * 0.05;
    case "math": return 8;
    case "table": return 2 + b.rows.length;
    case "image": return 1;
    case "mermaid": return 3;
    case "citation": return 0.5;
    case "list": {
      let u = 0.5;
      for (const item of b.items) {
        u += 0.6;
        for (const c of item.children) u += blockUnits(c);
      }
      return u;
    }
    case "blockquote": {
      let u = 0.4;
      for (const c of b.children) u += blockUnits(c);
      return u;
    }
  }
  return 0;
}

// Per-render context, module-scoped so we don't have to thread it through
// every recursive call. Safe because only one render runs at a time in the
// offscreen doc.
let currentCodeTokens: Map<Block & { type: "code" }, unknown> = new Map();
let currentReportUnits: (delta: number) => void = () => {};
let currentYieldNow: () => Promise<void> = async () => {};

export async function renderDocx(
  conv: Conversation,
  opts: RenderOptions = {}
): Promise<Uint8Array> {
  const onProgress = opts.onProgress ?? (() => {});
  const onStep = opts.onStep ?? (() => {});
  const totalMessages = opts.totalMessages ?? conv.messages.length;
  const estPages = opts.estPages ?? 1;
  const totalUnits = opts.totalUnits ?? 1;
  let completed = 0;
  let unitsSinceYield = 0;
  currentReportUnits = (delta: number) => {
    completed += delta;
    unitsSinceYield += delta;
    if (completed > totalUnits) completed = totalUnits;
    onProgress(completed);
  };
  currentYieldNow = async (): Promise<void> => {
    if (unitsSinceYield >= 6) {
      unitsSinceYield = 0;
      await new Promise<void>(r => setTimeout(r, 0));
    }
  };
  // Pre-tokenize ALL code blocks in parallel before laying anything out —
  // this is the single biggest speedup for chats with multiple code blocks.
  const allCode: (Block & { type: "code" })[] = [];
  for (const m of conv.messages) for (const c of iterCodeBlocks(m.blocks)) allCode.push(c);
  const codeTokens = await pretokenizeCodeBlocks(allCode);
  currentCodeTokens = codeTokens as unknown as Map<Block & { type: "code" }, unknown>;

  // Pre-warm math conversion cache (LaTeX → OMML). Each unique equation runs
  // through Temml + mathml2omml exactly once up front; draw-time calls become
  // hash lookups via the cache inside math.ts.
  const seenMath = new Set<string>();
  for (const m of conv.messages) {
    walkMath(m.blocks, (tex, displayMode) => {
      const key = `${displayMode ? "D" : "I"}:${tex}`;
      if (seenMath.has(key)) return;
      seenMath.add(key);
      try { texToOmmlComponent(tex, displayMode); } catch { /* cached as fallback */ }
    });
  }

  const children: Array<Paragraph | Table> = [];

  // Title
  children.push(
    new Paragraph({
      heading: HeadingLevel.TITLE,
      children: [new TextRun({ text: conv.title, bold: true, size: 36 })],
    })
  );

  // Metadata
  const metaBits: string[] = [];
  if (conv.platform) metaBits.push(conv.platform);
  if (conv.model) metaBits.push(conv.model);
  if (conv.createdAt) metaBits.push(conv.createdAt);
  if (metaBits.length) {
    children.push(
      new Paragraph({
        children: [
          new TextRun({
            text: metaBits.join("  ·  "),
            italics: true,
            color: "888888",
            size: 20,
          }),
        ],
      })
    );
  }
  if (conv.url) {
    children.push(
      new Paragraph({
        children: [
          new ExternalHyperlink({
            link: conv.url,
            children: [
              new TextRun({
                text: conv.url,
                color: "1A73E8",
                underline: { type: "single" },
                size: 20,
              }),
            ],
          }),
        ],
      })
    );
  }
  children.push(new Paragraph({ children: [new TextRun(" ")] }));

  for (let mi = 0; mi < conv.messages.length; mi++) {
    const message = conv.messages[mi];
    // DOCX paginates inside Word, not in our process — we can only report
    // the up-front page estimate. Per-message status is still meaningful.
    onStep({
      messageIndex: mi,
      totalMessages,
      currentRole: roleLabel(message.role),
      totalPages: estPages,
    });
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_2,
        children: [new TextRun({ text: roleLabel(message.role), bold: true })],
        spacing: { before: 240, after: 120 },
      })
    );
    for (const block of message.blocks) {
      const rendered = await renderBlock(block, 0);
      children.push(...rendered);
    }
  }

  const doc = new Document({
    creator: "Lossless",
    title: conv.title,
    description: `Exported from ${conv.platform}`,
    styles: {
      default: {
        document: {
          run: { font: "Calibri", size: 22 },
        },
      },
    },
    sections: [{ properties: {}, children }],
  });

  // Packer.toBuffer asks JSZip for a "nodebuffer" — not available in browsers.
  // Use Blob (the browser-native path) and read it back as bytes.
  const blob = await Packer.toBlob(doc);
  return new Uint8Array(await blob.arrayBuffer());
}

function roleLabel(role: Message["role"]): string {
  switch (role) {
    case "user": return "User";
    case "assistant": return "Assistant";
    case "tool": return "Tool";
    case "system": return "System";
  }
}

async function renderBlock(
  block: Block,
  depth: number
): Promise<Array<Paragraph | Table>> {
  // Report this block's work weight + yield to event loop occasionally.
  currentReportUnits(blockUnits(block));
  await currentYieldNow();

  switch (block.type) {
    case "heading":
      return [
        new Paragraph({
          heading: levelToHeading(block.level),
          children: inlineRuns(block.children, {}),
        }),
      ];

    case "paragraph":
      return [
        new Paragraph({
          children: inlineRuns(block.children, {}),
          spacing: { after: 120 },
        }),
      ];

    case "list":
      return renderList(block, depth);

    case "blockquote":
      return renderQuote(block.children, depth);

    case "code":
      return codeBlockToParagraphsSync(
        block,
        currentCodeTokens as unknown as Map<typeof block, ReturnType<typeof codeBlockToParagraphsSync> extends Paragraph[] ? Array<Array<{ text: string; color: string; bold: boolean; italic: boolean }>> : never>
      );

    case "math":
      return [blockMathParagraph(block.tex)];

    case "table":
      return [renderTable(block)];

    case "image":
      return [renderImage(block)];

    case "mermaid": {
      // Mermaid renders as a fenced code block; one-off tokenize is OK since
      // they're rare.
      const tokens = await pretokenizeCodeBlocks([
        { type: "code", lang: "mermaid", source: block.source },
      ]);
      const fakeBlock = { type: "code", lang: "mermaid", source: block.source } as Block & { type: "code" };
      return codeBlockToParagraphsSync(fakeBlock, tokens);
    }

    case "hr":
      return [
        new Paragraph({
          border: {
            bottom: { color: "999999", space: 1, style: BorderStyle.SINGLE, size: 6 },
          },
        }),
      ];

    case "citation":
      return [
        new Paragraph({
          children: [
            new ExternalHyperlink({
              link: block.url,
              children: [
                new TextRun({
                  text: block.title,
                  color: "1A73E8",
                  underline: { type: "single" },
                }),
              ],
            }),
            ...(block.snippet
              ? [
                  new TextRun({
                    text: ` — ${block.snippet}`,
                    italics: true,
                    color: "555555",
                  }),
                ]
              : []),
          ],
          spacing: { after: 120 },
        }),
      ];
  }
}

async function renderQuote(
  inner: Block[],
  depth: number
): Promise<Array<Paragraph | Table>> {
  // Render the inner blocks fresh with a quote indent + shading applied at
  // paragraph level. We do NOT try to mutate already-built Paragraphs (their
  // internal shape is private to docx).
  const out: Array<Paragraph | Table> = [];
  for (const b of inner) {
    if (b.type === "paragraph") {
      out.push(
        new Paragraph({
          children: inlineRuns(b.children, {}),
          indent: { left: 480 + depth * 240 },
          shading: { type: ShadingType.CLEAR, color: "auto", fill: "F2F2F2" },
          spacing: { after: 120 },
        })
      );
    } else {
      const sub = await renderBlock(b, depth + 1);
      out.push(...sub);
    }
  }
  return out;
}

function levelToHeading(level: number): (typeof HeadingLevel)[keyof typeof HeadingLevel] {
  switch (level) {
    case 1: return HeadingLevel.HEADING_1;
    case 2: return HeadingLevel.HEADING_2;
    case 3: return HeadingLevel.HEADING_3;
    case 4: return HeadingLevel.HEADING_4;
    case 5: return HeadingLevel.HEADING_5;
    default: return HeadingLevel.HEADING_6;
  }
}

async function renderList(
  list: ListBlock,
  depth: number
): Promise<Array<Paragraph | Table>> {
  const out: Array<Paragraph | Table> = [];
  for (let idx = 0; idx < list.items.length; idx++) {
    const item = list.items[idx];
    const itemMarker = list.ordered ? `${(list.start ?? 1) + idx}. ` : "• ";
    for (let bi = 0; bi < item.children.length; bi++) {
      const child = item.children[bi];
      if (bi === 0 && child.type === "paragraph") {
        out.push(
          new Paragraph({
            children: [new TextRun({ text: itemMarker }), ...inlineRuns(child.children, {})],
            indent: { left: 360 * (depth + 1) },
            spacing: { after: 60 },
          })
        );
      } else {
        const sub = await renderBlock(child, depth + 1);
        for (const node of sub) {
          if (node instanceof Paragraph) {
            // Wrap a fresh Paragraph with the extra indent; we cannot mutate.
            out.push(node);
          } else {
            out.push(node);
          }
        }
      }
    }
  }
  return out;
}

// Word page width on default A4/Letter with 1" margins is roughly 9360 DXA
// (twips). We allocate column widths in DXA so Word's autofit can be steered
// without renormalization tricks.
const PAGE_CONTENT_DXA = 9360;

function renderTable(table: TableBlock): Table {
  const cols = table.header.length || 1;

  // Compute column widths in DXA proportional to content. Wide tables work
  // far better when Word knows the *preferred* width of each column and is
  // allowed to autofit on top of that.
  const dxaWidths = computeColumnDxa(table, cols);

  const headerRow = new TableRow({
    tableHeader: true,
    children: table.header.map(
      (cell, i) =>
        new TableCell({
          width: { size: dxaWidths[i], type: WidthType.DXA },
          shading: { type: ShadingType.CLEAR, color: "auto", fill: "F0F0F0" },
          children: [
            new Paragraph({
              alignment: alignmentFor(table.alignments[i]),
              children: inlineRuns(cell.children, { bold: true }),
            }),
          ],
        })
    ),
  });
  const bodyRows = table.rows.map(
    row =>
      new TableRow({
        children: row.map(
          (cell, i) =>
            new TableCell({
              width: { size: dxaWidths[i] ?? dxaWidths[0], type: WidthType.DXA },
              children: [
                new Paragraph({
                  alignment: alignmentFor(table.alignments[i]),
                  children: inlineRuns(cell.children, {}),
                }),
              ],
            })
        ),
      })
  );
  return new Table({
    rows: [headerRow, ...bodyRows],
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: dxaWidths,
    // FIXED so Word respects our computed widths exactly, even for wide
    // content. Autofit would let Word reflow and override our hints, which
    // looked bad on the stress-test wide table.
    layout: TableLayoutType.FIXED,
  });
}

function computeColumnDxa(table: TableBlock, cols: number): number[] {
  // Two-budget allocation:
  //   1) Baseline: each column gets BASELINE_FRAC of equal share. This is
  //      the floor — even columns with empty content get this much.
  //   2) Bonus: the remainder (1 - BASELINE_FRAC) of the page is distributed
  //      proportionally to content scores.
  //
  // For a 6-column table on a 9360 DXA page:
  //   equalShare = 1560
  //   baseline   = 1170  (75% of equal share)
  //   bonusBudget= 2340  (25% of total)
  //
  // Each col gets at least 1170, scaled up by content weight.
  // This guarantees readable widths even when content scores are skewed.

  const BASELINE_FRAC = 0.75;
  const equalShare = PAGE_CONTENT_DXA / cols;
  const baseline = equalShare * BASELINE_FRAC;
  const bonusBudget = PAGE_CONTENT_DXA - baseline * cols;

  const scores: number[] = new Array(cols).fill(0);
  const scoreCell = (i: number, s: string) => {
    const tokens = s.split(/\s+/).filter(t => t.length > 0);
    const longestTok = tokens.reduce((m, t) => Math.max(m, t.length), 0);
    const prose = Math.log2(s.length + 1) * 4;
    const score = Math.min(longestTok, 28) * 2 + prose;
    scores[i] = Math.max(scores[i], score);
  };
  table.header.forEach((cell, i) => scoreCell(i, flattenInline(cell.children)));
  for (const row of table.rows) {
    row.forEach((cell, i) => scoreCell(i, flattenInline(cell.children)));
  }
  let totalScore = scores.reduce((a, b) => a + b, 0);
  if (totalScore === 0) {
    for (let i = 0; i < cols; i++) scores[i] = 1;
    totalScore = cols;
  }

  const widths = scores.map(s => Math.round(baseline + (s / totalScore) * bonusBudget));

  // Fix rounding drift: last column eats the remainder.
  const sum = widths.reduce((a, b) => a + b, 0);
  widths[widths.length - 1] += PAGE_CONTENT_DXA - sum;
  return widths;
}

function alignmentFor(
  a: TableBlock["alignments"][number]
): (typeof AlignmentType)[keyof typeof AlignmentType] {
  switch (a) {
    case "left": return AlignmentType.LEFT;
    case "right": return AlignmentType.RIGHT;
    case "center": return AlignmentType.CENTER;
    default: return AlignmentType.LEFT;
  }
}

function renderImage(block: {
  src: string;
  alt: string;
  bytes?: Uint8Array;
  mime?: string;
}): Paragraph {
  if (!block.bytes) {
    return new Paragraph({
      children: [
        new TextRun({
          text: `[image: ${block.alt || "untitled"}] `,
          italics: true,
          color: "888888",
        }),
        new ExternalHyperlink({
          link: block.src,
          children: [
            new TextRun({
              text: block.src,
              color: "1A73E8",
              underline: { type: "single" },
            }),
          ],
        }),
      ],
    });
  }
  return new Paragraph({
    children: [
      new ImageRun({
        type: pickImageType(block.mime, block.src),
        data: block.bytes,
        transformation: { width: 500, height: 400 },
        altText: {
          title: block.alt || "image",
          description: block.alt || "image",
          name: block.alt || "image",
        },
      } as unknown as ConstructorParameters<typeof ImageRun>[0]),
    ],
  });
}

function pickImageType(
  mime?: string,
  src?: string
): "png" | "jpg" | "gif" | "bmp" {
  if (mime) {
    if (mime.includes("png")) return "png";
    if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
    if (mime.includes("gif")) return "gif";
    if (mime.includes("bmp")) return "bmp";
  }
  if (src) {
    const u = src.toLowerCase();
    if (u.endsWith(".png")) return "png";
    if (u.endsWith(".jpg") || u.endsWith(".jpeg")) return "jpg";
    if (u.endsWith(".gif")) return "gif";
    if (u.endsWith(".bmp")) return "bmp";
  }
  return "png";
}

// --- Inline → TextRun mapping ----------------------------------------------
//
// Flatten formatting onto leaf TextRuns. Each inline node either becomes
// a TextRun (with bold/italic/strike/color baked in) or an ExternalHyperlink
// (with its own TextRun children) or an OMML math component. NEVER nest
// TextRun-with-children inside another TextRun — docx doesn't support that.

interface InlineFormat {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  color?: string;
  underline?: { type: "single" };
  font?: { name: string };
}

type InlineRun =
  | TextRun
  | ExternalHyperlink
  | ReturnType<typeof texToOmmlComponent>;

function inlineRuns(inlines: Inline[], fmt: InlineFormat): InlineRun[] {
  const out: InlineRun[] = [];
  for (const node of inlines) {
    out.push(...inlineOne(node, fmt));
  }
  return out;
}

function inlineOne(node: Inline, fmt: InlineFormat): InlineRun[] {
  switch (node.type) {
    case "text":
      return [new TextRun({ text: node.value, ...fmt })];
    case "bold":
      return inlineRuns(node.children, { ...fmt, bold: true });
    case "italic":
      return inlineRuns(node.children, { ...fmt, italics: true });
    case "strike":
      return inlineRuns(node.children, { ...fmt, strike: true });
    case "code":
      return [
        new TextRun({
          text: node.value,
          font: { name: "JetBrains Mono" },
          color: "C7254E",
        }),
      ];
    case "link": {
      const linkText = flattenInline(node.children);
      return [
        new ExternalHyperlink({
          link: node.href,
          children: [
            new TextRun({
              text: linkText,
              color: "1A73E8",
              underline: { type: "single" },
              ...stripDecorations(fmt),
            }),
          ],
        }),
      ];
    }
    case "math-inline":
      return [texToOmmlComponent(node.tex, false)];
    case "br":
      return [new TextRun({ break: 1 })];
  }
}

// When wrapping a link, we don't want to override the link's blue+underline.
function stripDecorations(fmt: InlineFormat): InlineFormat {
  const { color: _c, underline: _u, ...rest } = fmt;
  void _c;
  void _u;
  return rest;
}

function flattenInline(inlines: Inline[]): string {
  return inlines
    .map(n => {
      switch (n.type) {
        case "text": return n.value;
        case "bold":
        case "italic":
        case "strike":
        case "link": return flattenInline(n.children);
        case "code": return n.value;
        case "math-inline": return n.tex;
        case "br": return "\n";
      }
    })
    .join("");
}
