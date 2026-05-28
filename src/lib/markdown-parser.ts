// Minimal markdown → AST parser tailored for AI-chat output.
// Handles: ATX headings, fenced code, tables (GFM), blockquotes, ordered/unordered
// (nested) lists, hr, paragraphs, and inline: bold, italic, strike, code, links,
// images, line breaks, and math ($...$ inline / $$...$$ block).

import type {
  Block,
  Inline,
  ListBlock,
  ListItem,
  TableBlock,
  TableCell,
} from "../ast/types";
import { text } from "../ast/types";

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line — skip.
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // ATX heading
    const headingMatch = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        type: "heading",
        level,
        children: parseInline(headingMatch[2]),
      });
      i++;
      continue;
    }

    // Fenced code (``` or ~~~). CommonMark "info string" after the opening
    // fence can be ANY text (e.g. Gemini emits "```code snippet"). We accept
    // anything trailing and treat the first whitespace-separated token as
    // the language hint.
    //
    // CRITICAL: this regex must agree with `isBlockStart`'s fence detection.
    // If isBlockStart says "fence here" but this regex rejects, the paragraph
    // collector never advances `i` and parseMarkdown loops forever.
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*(.*?)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const infoString = fenceMatch[2] || "";
      // First whitespace-separated word is the language; the rest is meta we
      // discard. So "code snippet" → lang="code", "rust no_run" → lang="rust".
      const lang = infoString.split(/\s+/)[0] || "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // closing fence
      blocks.push({ type: "code", lang, source: codeLines.join("\n") });
      continue;
    }

    // Block math: $$...$$ on its own line(s)
    if (/^\s*\$\$\s*$/.test(line)) {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i])) {
        mathLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "math", display: "block", tex: mathLines.join("\n").trim() });
      continue;
    }
    // Block math single-line: $$ ... $$
    const inlineBlockMath = line.match(/^\s*\$\$(.+)\$\$\s*$/);
    if (inlineBlockMath) {
      blocks.push({ type: "math", display: "block", tex: inlineBlockMath[1].trim() });
      i++;
      continue;
    }
    // Block math opens on this line with content, closes on a later line.
    // Grok emits this shape for cases/aligned blocks:
    //   $$ V(x) = \begin{cases}
    //   ...
    //   \end{cases} $$
    // Without this branch, isBlockStart sees `^\s*\$\$` and the paragraph
    // collector skips the line, but no rule consumes it → infinite loop.
    if (/^\s*\$\$/.test(line)) {
      const openContent = line.replace(/^\s*\$\$\s*/, "");
      let j = i + 1;
      let foundClose = false;
      while (j < lines.length) {
        if (/\$\$\s*$/.test(lines[j])) { foundClose = true; break; }
        j++;
      }
      if (foundClose) {
        const mathLines: string[] = [];
        if (openContent.trim()) mathLines.push(openContent);
        for (let k = i + 1; k < j; k++) mathLines.push(lines[k]);
        const closeLine = lines[j].replace(/\$\$\s*$/, "");
        if (closeLine.trim()) mathLines.push(closeLine);
        blocks.push({ type: "math", display: "block", tex: mathLines.join("\n").trim() });
        i = j + 1;
        continue;
      }
      // No closing fence found — demote to a paragraph so we still advance.
      // Better to render `$$ foo` as text than to hang forever.
      blocks.push({ type: "paragraph", children: parseInline(line) });
      i++;
      continue;
    }
    // Block math \[ ... \]
    if (/^\s*\\\[\s*$/.test(line)) {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*\\\]\s*$/.test(lines[i])) {
        mathLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "math", display: "block", tex: mathLines.join("\n").trim() });
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", children: parseMarkdown(quoteLines.join("\n")) });
      continue;
    }

    // Table (GFM)
    const tableResult = tryParseTable(lines, i);
    if (tableResult) {
      blocks.push(tableResult.block);
      i = tableResult.nextIndex;
      continue;
    }

    // List (ordered or unordered)
    const listResult = tryParseList(lines, i);
    if (listResult) {
      blocks.push(listResult.block);
      i = listResult.nextIndex;
      continue;
    }

    // Paragraph — collect consecutive non-blank, non-block lines
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !isBlockStart(lines, i)
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length) {
      blocks.push({
        type: "paragraph",
        children: parseInline(paraLines.join("\n")),
      });
    }
  }

  return blocks;
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i];
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
  if (/^\s*\$\$/.test(line)) return true;
  if (/^\s*\\\[/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
  // List start
  if (/^\s*([-*+])\s+/.test(line)) return true;
  if (/^\s*\d+[.)]\s+/.test(line)) return true;
  // Table header followed by separator
  if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(lines[i + 1])) return true;
  return false;
}

function tryParseTable(lines: string[], i: number): { block: TableBlock; nextIndex: number } | null {
  const headerLine = lines[i];
  if (!headerLine.includes("|")) return null;
  const sepLine = lines[i + 1];
  if (!sepLine || !/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(sepLine)) return null;

  const splitRow = (s: string): string[] =>
    s.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(c => c.trim());

  // Table cells frequently contain raw LaTeX. Three patterns we handle:
  //   (a) Wrapped in \(...\) or \[...\] — strip delimiters, pass tex to math
  //   (b) Wrapped in $...$ — handled by parseInline already
  //   (c) Bare LaTeX with no delimiters (`\bar{x}=\frac{1}{n}...`) — auto-detect
  // For (a) and (c) we route the whole cell to math-inline. For mixed cells
  // (text + inline math, or backticked math), we let parseInline handle it.
  const parseCell = (c: string): Inline[] => {
    if (c.length < 2) return parseInline(c);
    // (a) \(...\) delimiters — strip and treat as math
    const parenMatch = c.match(/^\\\((.+)\\\)$/s);
    if (parenMatch) {
      return [{ type: "math-inline", tex: parenMatch[1].trim() }];
    }
    // (a') \[...\] display-math delimiters
    const brackMatch = c.match(/^\\\[(.+)\\\]$/s);
    if (brackMatch) {
      return [{ type: "math-inline", tex: brackMatch[1].trim() }];
    }
    // (c) Bare LaTeX — only when the cell is *purely* LaTeX with no
    // user-visible delimiters. If the cell contains "$" (inline math
    // boundaries) or "`" (code-quoted math) or "\(" (paren math), let
    // parseInline split the content so Temml never sees the delimiters.
    const hasDelimiters = /[`$]|\\\(|\\\[/.test(c);
    if (!hasDelimiters && looksLikeLatex(c)) {
      return [{ type: "math-inline", tex: stripMathDelimiters(c) }];
    }
    // Otherwise fall through to normal inline parsing (handles $...$).
    return parseInline(c);
  };

  const headerCells = splitRow(headerLine).map<TableCell>(c => ({ children: parseCell(c) }));
  const alignments = splitRow(sepLine).map(s => {
    const left = s.startsWith(":");
    const right = s.endsWith(":");
    if (left && right) return "center" as const;
    if (right) return "right" as const;
    if (left) return "left" as const;
    return null;
  });

  const rows: TableCell[][] = [];
  let j = i + 2;
  while (j < lines.length && lines[j].includes("|") && !/^\s*$/.test(lines[j])) {
    rows.push(splitRow(lines[j]).map<TableCell>(c => ({ children: parseCell(c) })));
    j++;
  }

  return {
    block: { type: "table", header: headerCells, rows, alignments },
    nextIndex: j,
  };
}

function tryParseList(lines: string[], i: number): { block: ListBlock; nextIndex: number } | null {
  const firstLine = lines[i];
  const ulMatch = firstLine.match(/^(\s*)([-*+])\s+(.*)$/);
  const olMatch = firstLine.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
  if (!ulMatch && !olMatch) return null;

  const ordered = !!olMatch;
  const baseIndent = (ulMatch ?? olMatch)![1].length;
  const start = olMatch ? parseInt(olMatch[2], 10) : undefined;

  const items: ListItem[] = [];
  let j = i;
  while (j < lines.length) {
    const line = lines[j];
    if (/^\s*$/.test(line)) {
      // Allow single blank line between items
      if (j + 1 < lines.length && matchesListMarker(lines[j + 1], baseIndent, ordered)) {
        j++;
        continue;
      }
      break;
    }
    const m = ordered
      ? line.match(/^(\s*)(\d+)[.)]\s+(.*)$/)
      : line.match(/^(\s*)([-*+])\s+(.*)$/);
    if (!m || m[1].length !== baseIndent) break;

    // Collect item content (first line + continuation lines indented deeper)
    const itemLines: string[] = [m[3]];
    j++;
    while (j < lines.length) {
      const cont = lines[j];
      if (/^\s*$/.test(cont)) {
        // peek ahead: continuation only if next non-blank is more indented than baseIndent
        // and not a new list marker at base indent
        if (j + 1 < lines.length && matchesListMarker(lines[j + 1], baseIndent, ordered)) break;
        if (j + 1 < lines.length && /^\s+\S/.test(lines[j + 1]) && getIndent(lines[j + 1]) > baseIndent) {
          itemLines.push("");
          j++;
          continue;
        }
        break;
      }
      if (matchesListMarker(cont, baseIndent, ordered)) break;
      if (getIndent(cont) <= baseIndent && !/^\s/.test(cont)) break;
      // Strip the item's base indent for nested parsing
      itemLines.push(cont.replace(new RegExp(`^\\s{0,${baseIndent + 2}}`), ""));
      j++;
    }

    items.push({ children: parseMarkdown(itemLines.join("\n")) });
  }

  return {
    block: { type: "list", ordered, start, items },
    nextIndex: j,
  };
}

function getIndent(line: string): number {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

function matchesListMarker(line: string, indent: number, ordered: boolean): boolean {
  if (getIndent(line) !== indent) return false;
  return ordered ? /^\s*\d+[.)]\s+/.test(line) : /^\s*[-*+]\s+/.test(line);
}

// --- Inline parsing ---------------------------------------------------------

export function parseInline(src: string, depth = 0): Inline[] {
  // Safety net: recursion-depth guard. Each emphasis/bold/strike span spawns
  // a recursive parseInline on its inner content. Pathological dense-math
  // markdown could nest many levels; if we ever recurse past this depth we
  // stop interpreting markup and emit the rest as plain text. 32 is well
  // beyond any real document but cheap to enforce.
  if (depth > 32) return [text(src)];
  const out: Inline[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push(text(buf));
      buf = "";
    }
  };

  // Precomputed: lookup table for "interesting" chars (anything that might
  // start formatting). Lets us skip whole runs of plain text in O(1) per char.
  const SPECIAL = new Uint8Array(128);
  for (const c of "\\$`*_~![]\n") SPECIAL[c.charCodeAt(0)] = 1;

  while (i < src.length) {
    // Fast-path: skip ahead while chars are "plain" (not in SPECIAL set).
    // For typical paragraphs that's tens or hundreds of chars per skip.
    let j = i;
    const len = src.length;
    while (j < len) {
      const code = src.charCodeAt(j);
      if (code < 128 && SPECIAL[code]) break;
      j++;
    }
    if (j > i) {
      buf += src.slice(i, j);
      i = j;
      if (i >= len) break;
    }

    const ch = src[i];

    // Hard line break: two spaces + newline, or backslash + newline
    if ((ch === " " && src[i + 1] === " " && src[i + 2] === "\n") || (ch === "\\" && src[i + 1] === "\n")) {
      flush();
      out.push({ type: "br" });
      i += ch === " " ? 3 : 2;
      continue;
    }

    // Inline math: $...$  (not escaped, no $$)
    if (ch === "$" && src[i + 1] !== "$") {
      const end = findUnescaped(src, "$", i + 1);
      if (end !== -1 && end > i + 1) {
        const tex = src.slice(i + 1, end);
        // Heuristic: avoid catching currency like "$5" — require non-space after $ and non-space before closing $
        if (!/^\s/.test(tex) && !/\s$/.test(tex) && tex.length > 0) {
          flush();
          out.push({ type: "math-inline", tex });
          i = end + 1;
          continue;
        }
      }
    }
    // Inline math \( ... \)
    if (ch === "\\" && src[i + 1] === "(") {
      const end = src.indexOf("\\)", i + 2);
      if (end !== -1) {
        flush();
        out.push({ type: "math-inline", tex: src.slice(i + 2, end).trim() });
        i = end + 2;
        continue;
      }
    }

    // Inline code: `...`
    if (ch === "`") {
      // Count opening backticks
      let ticks = 0;
      while (src[i + ticks] === "`") ticks++;
      const open = "`".repeat(ticks);
      const closeIdx = src.indexOf(open, i + ticks);
      if (closeIdx !== -1) {
        flush();
        const code = src.slice(i + ticks, closeIdx).replace(/^\s+|\s+$/g, "");
        // ChatGPT often wraps math in backticks instead of $...$ — auto-detect
        // LaTeX-looking content and route to math-inline.
        if (looksLikeLatex(code)) {
          out.push({ type: "math-inline", tex: stripMathDelimiters(code) });
        } else {
          out.push({ type: "code", value: code });
        }
        i = closeIdx + ticks;
        continue;
      }
    }

    // Bold ** or __
    if ((ch === "*" || ch === "_") && src[i + 1] === ch) {
      // CommonMark intra-word rule for `_`: it can only be an opener when the
      // preceding char is whitespace/punctuation/start, and a closer when the
      // following char is whitespace/punctuation/end. Without this rule, LaTeX
      // subscripts like `g_{\mu\nu}` trigger emphasis matching and the
      // recursive parseInline blows up in O(N²) or worse on dense math.
      if (ch === "_" && !canOpenUnderscore(src, i)) {
        buf += ch + ch;
        i += 2;
        continue;
      }
      const marker = ch + ch;
      const end = src.indexOf(marker, i + 2);
      if (end !== -1 && end > i + 2 && (ch !== "_" || canCloseUnderscore(src, end))) {
        flush();
        out.push({ type: "bold", children: parseInline(src.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    // Italic * or _
    if (ch === "*" || ch === "_") {
      if (ch === "_" && !canOpenUnderscore(src, i)) {
        buf += ch;
        i++;
        continue;
      }
      const end = findInlineClose(src, ch, i + 1);
      if (end !== -1 && end > i + 1 && (ch !== "_" || canCloseUnderscore(src, end))) {
        flush();
        out.push({ type: "italic", children: parseInline(src.slice(i + 1, end), depth + 1) });
        i = end + 1;
        continue;
      }
    }

    // Strike ~~
    if (ch === "~" && src[i + 1] === "~") {
      const end = src.indexOf("~~", i + 2);
      if (end !== -1) {
        flush();
        out.push({ type: "strike", children: parseInline(src.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    // Image ![alt](src) — emitted as inline link-shaped node (renderers can promote
    // to block image if it's alone in a paragraph).
    if (ch === "!" && src[i + 1] === "[") {
      const closeBracket = src.indexOf("]", i + 2);
      if (closeBracket !== -1 && src[closeBracket + 1] === "(") {
        const closeParen = src.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const alt = src.slice(i + 2, closeBracket);
          const url = src.slice(closeBracket + 2, closeParen);
          flush();
          // Represent as link to keep inline simple; image-block promotion happens later.
          out.push({ type: "link", href: url, children: [text(alt || url)] });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Link [text](href)
    if (ch === "[") {
      const closeBracket = findUnescaped(src, "]", i + 1);
      if (closeBracket !== -1 && src[closeBracket + 1] === "(") {
        const closeParen = src.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const linkText = src.slice(i + 1, closeBracket);
          const href = src.slice(closeBracket + 2, closeParen);
          flush();
          out.push({ type: "link", href, children: parseInline(linkText) });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Newline → soft break (space)
    if (ch === "\n") {
      buf += " ";
      i++;
      continue;
    }

    // Escape
    if (ch === "\\" && i + 1 < src.length) {
      buf += src[i + 1];
      i += 2;
      continue;
    }

    buf += ch;
    i++;
  }
  flush();
  return out;
}

// Heuristic: is this code-span content actually LaTeX that ChatGPT wrapped
// in backticks by mistake? Conservative — we want true negatives on legitimate
// code (paths like C:\Users\foo, regex \d+, escapes \n\t).
// Strip math delimiters the user may have included inside a backticked or
// table-cell math span: `$...$`, `\(...\)`, `\[...\]`, `$$...$$`. Temml errors
// on a leading `$` because `$` is not a valid token in math mode.
// Trims leading zero-width chars too (ZWSP/ZWNJ/ZWJ/BOM/NBSP) which .trim()
// misses but which still defeat startsWith("$") matching.
const INVISIBLE_TRIM_RE = /^[​‌‍﻿⁠ \s]+|[​‌‍﻿⁠ \s]+$/g;

function stripMathDelimiters(s: string): string {
  let t = s.replace(INVISIBLE_TRIM_RE, "");
  if (t.startsWith("$$") && t.endsWith("$$") && t.length >= 4) {
    return t.slice(2, -2).replace(INVISIBLE_TRIM_RE, "");
  }
  if (t.startsWith("$") && t.endsWith("$") && t.length >= 2) {
    return t.slice(1, -1).replace(INVISIBLE_TRIM_RE, "");
  }
  if (t.startsWith("\\(") && t.endsWith("\\)") && t.length >= 4) {
    return t.slice(2, -2).replace(INVISIBLE_TRIM_RE, "");
  }
  if (t.startsWith("\\[") && t.endsWith("\\]") && t.length >= 4) {
    return t.slice(2, -2).replace(INVISIBLE_TRIM_RE, "");
  }
  return t;
}

function looksLikeLatex(s: string): boolean {
  if (!s) return false;
  // Common code-language tells that mean "this is real code, not LaTeX"
  if (/\b(?:function|return|const|let|var|import|from|class|public|private|def|if|else|for|while|switch|case|print|println|console\.log|System\.out)\b/.test(s)) return false;
  if (/^[A-Z]:[\\/]/.test(s.trim())) return false; // Windows path
  if (/^\/[a-zA-Z]/.test(s.trim()) && !/\\/.test(s.trim())) return false; // Unix path (no backslashes)
  if (/[(){};,]\s*\/\//.test(s)) return false; // C-style comment
  if (/=>\s*[a-z(]/.test(s)) return false; // arrow function
  if (/[a-z]\(/.test(s) && !/\\(?:operatorname|text|mathbb|mathcal|mathfrak|mathbf|mathrm|mathit|sf|tt|frac|sqrt|sum|prod|int)/.test(s)) {
    // Function-call-like with NO LaTeX command — probably code
    if (!/\\[A-Za-z]+/.test(s)) return false;
  }
  // Positive signals
  const latexCommandCount = (s.match(/\\[A-Za-z]+/g) ?? []).length;
  if (latexCommandCount === 0) return false;
  // If the span starts with a LaTeX command, very likely math.
  if (/^\s*\\[A-Za-z]+/.test(s)) return true;
  // Contains characteristic math structures.
  if (/[_^]\{[^}]*\}/.test(s)) return true; // _{...} or ^{...}
  if (/\\(?:frac|sqrt|sum|prod|int|lim|mathbb|mathcal|mathfrak|alpha|beta|gamma|delta|epsilon|theta|lambda|mu|nu|pi|rho|sigma|tau|phi|chi|psi|omega|Alpha|Beta|Gamma|Delta|Sigma|Omega|infty|partial|nabla|cdot|times|pm|leq|geq|neq|approx|in|notin|forall|exists)\b/.test(s)) return true;
  // Two or more LaTeX commands is a very strong signal.
  if (latexCommandCount >= 2) return true;
  return false;
}

function findUnescaped(src: string, char: string, start: number): number {
  for (let k = start; k < src.length; k++) {
    if (src[k] === "\\") { k++; continue; }
    if (src[k] === char) return k;
  }
  return -1;
}

function findInlineClose(src: string, char: string, start: number): number {
  // Don't close if doubled (handled by bold) or if escaped.
  for (let k = start; k < src.length; k++) {
    if (src[k] === "\\") { k++; continue; }
    if (src[k] === char) {
      if (src[k + 1] === char) return -1; // doubled, leave for bold pass
      return k;
    }
  }
  return -1;
}

// CommonMark "intra-word _ doesn't emphasize" rule. A `_` (or `__`) at
// position i can OPEN emphasis only when the previous char is whitespace,
// punctuation, or start-of-string. This stops LaTeX subscripts like
// `g_{\mu\nu}` and identifiers like `default_factory` from triggering an
// O(N²)+ recursive parseInline scan over dense math text.
function canOpenUnderscore(src: string, i: number): boolean {
  if (i === 0) return true;
  const prev = src[i - 1];
  return !isAlnum(prev);
}

// A `_` can CLOSE emphasis only when the following char is whitespace,
// punctuation, or end-of-string. Mirrors canOpenUnderscore.
function canCloseUnderscore(src: string, i: number): boolean {
  // `i` points at the closing `_` (or first `_` of `__`); the char AFTER the
  // closing marker is what matters for the boundary test.
  const next = src[i + 1];
  if (next === undefined) return true;
  return !isAlnum(next);
}

function isAlnum(c: string | undefined): boolean {
  if (!c) return false;
  const code = c.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||   // 0-9
    (code >= 65 && code <= 90) ||   // A-Z
    (code >= 97 && code <= 122) ||  // a-z
    code > 127                       // unicode letters, conservatively
  );
}
