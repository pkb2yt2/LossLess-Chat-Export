// Code blocks → colored TextRuns. Uses Shiki to tokenize so the output is
// real selectable text with per-token color, not an image.

import { Paragraph, TextRun, ShadingType, AlignmentType } from "docx";
import type { CodeBlock } from "../../ast/types";
import { bundledLanguages, createHighlighter, type Highlighter } from "shiki";

const MONO = "JetBrains Mono";

let highlighterPromise: Promise<Highlighter> | null = null;
let loadedLangs = new Set<string>();

// Create the highlighter ONCE per offscreen-doc lifetime, lazily, with the
// subset of languages that actually appear in this conversation. Cuts cold-
// start from seconds to milliseconds for chats with few code languages.
export async function ensureHighlighter(langs: string[]): Promise<Highlighter> {
  const wanted = new Set(
    langs
      .map(normalizeLang)
      .filter(l => l !== "text" && l in bundledLanguages)
  );
  if (!highlighterPromise) {
    loadedLangs = new Set(wanted);
    highlighterPromise = createHighlighter({
      themes: ["github-light"],
      langs: Array.from(wanted) as never[],
    });
    return highlighterPromise;
  }
  const hl = await highlighterPromise;
  // Add any new languages that weren't in the initial set.
  const toLoad = Array.from(wanted).filter(l => !loadedLangs.has(l));
  for (const l of toLoad) {
    try {
      await hl.loadLanguage(l as never);
      loadedLangs.add(l);
    } catch {
      // Unbundled or malformed grammar — block falls back to plain text in the catch below.
    }
  }
  return hl;
}

type TokenLine = Array<{ text: string; color: string; bold: boolean; italic: boolean }>;

// Pre-tokenize multiple code blocks in parallel and cache by reference.
export async function pretokenizeCodeBlocks(
  blocks: CodeBlock[]
): Promise<Map<CodeBlock, TokenLine[]>> {
  if (blocks.length === 0) return new Map();
  const langs = Array.from(new Set(blocks.map(b => normalizeLang(b.lang))));
  const hl = await ensureHighlighter(langs);
  const out = new Map<CodeBlock, TokenLine[]>();
  await Promise.all(
    blocks.map(async block => {
      const lang = normalizeLang(block.lang);
      let lines: TokenLine;
      const plainFallback = () =>
        block.source.split("\n").map(line => [
          // Expand tabs → 4 spaces so width measurement and Word rendering stay
          // consistent. Real \t in a w:r breaks alignment in some Word versions.
          { text: line.replace(/\t/g, "    "), color: "24292e", bold: false, italic: false },
        ]);
      if (lang === "text" || !(lang in bundledLanguages)) {
        lines = plainFallback();
      } else {
        try {
          const tokensByLine = hl.codeToTokensBase(block.source, {
            lang: lang as never,
            theme: "github-light",
          });
          lines = tokensByLine.map(lineTokens =>
            lineTokens.map(t => ({
              text: t.content.replace(/\t/g, "    "),
              color: (t.color || "#24292e").replace("#", ""),
              bold: (t.fontStyle ?? 0) === 1,
              italic: (t.fontStyle ?? 0) === 2,
            }))
          );
        } catch {
          lines = plainFallback();
        }
      }
      out.set(block, lines);
    })
  );
  return out;
}

export function codeBlockToParagraphsSync(
  block: CodeBlock,
  cache: Map<CodeBlock, TokenLine[]>
): Paragraph[] {
  const lines = cache.get(block) ?? block.source.split("\n").map(line => [
    { text: line, color: "24292e", bold: false, italic: false },
  ]);
  return lines.map(
    lineTokens =>
      new Paragraph({
        spacing: { before: 0, after: 0, line: 240 },
        alignment: AlignmentType.LEFT,
        shading: { type: ShadingType.CLEAR, color: "auto", fill: "F6F8FA" },
        children: lineTokens.length
          ? lineTokens.map(
              t =>
                new TextRun({
                  text: t.text || " ",
                  font: { name: MONO },
                  color: t.color,
                  bold: t.bold,
                  italics: t.italic,
                  size: 18,
                })
            )
          : [new TextRun({ text: " ", font: { name: MONO }, size: 18 })],
      })
  );
}

// Backwards-compatible single-block helper (no caching) — slow path.
export async function codeBlockToParagraphs(block: CodeBlock): Promise<Paragraph[]> {
  const cache = await pretokenizeCodeBlocks([block]);
  return codeBlockToParagraphsSync(block, cache);
}

export function normalizeLang(lang: string): string {
  if (!lang) return "text";
  const l = lang.toLowerCase();
  const aliases: Record<string, string> = {
    "js": "javascript",
    "ts": "typescript",
    "py": "python",
    "rb": "ruby",
    "cs": "csharp",
    "sh": "bash",
    "shell": "bash",
    "yml": "yaml",
    "md": "markdown",
    "c++": "cpp",
    "h": "c",
    "hpp": "cpp",
  };
  return aliases[l] ?? l;
}
