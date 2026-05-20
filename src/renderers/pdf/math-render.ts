// MathML → PDF typeset rendering using pdf-lib's standard fonts.
//
// Pipeline:
//   • Temml renders LaTeX → MathML
//   • We parse the MathML into a tree (using DOMParser, available in offscreen)
//   • Layout pass: measure each node's width, ascent, descent
//   • Draw pass: emit PDF text operators with proper baseline alignment
//
// Coverage: identifiers, numbers, operators, super/sub, fractions, sqrt,
// matrices (basic), Greek letters and common math symbols via Symbol font.
// Fallback: anything we can't typeset is drawn as monospace LaTeX text.

import { rgb, type PDFFont, type RGB, PDFDocument, StandardFonts, type PDFPage } from "pdf-lib";
import { wrapFont } from "./layout";

function drawTextSafe(
  page: PDFPage,
  text: string,
  opts: { x: number; y: number; font: PDFFont; size: number; color: RGB }
) {
  // Both wrapped (Times/Helvetica) and unwrapped (Symbol) fonts go straight
  // through here; the wrapping logic in layout.wrapFont already protects the
  // text-flow fonts. Symbol uses its own encoding so we just trust the input
  // (which came from SYMBOL_MAP).
  try {
    page.drawText(text, opts);
  } catch {
    // Last-resort: per-char probe for unwrapped fonts (e.g. Symbol).
    let safe = "";
    for (const ch of text) {
      try {
        opts.font.encodeText(ch);
        safe += ch;
      } catch {
        safe += "?";
      }
    }
    try {
      page.drawText(safe, opts);
    } catch { /* give up — don't crash the export */ }
  }
}

export interface MathFonts {
  italic: PDFFont;      // Times-Italic — for variables (mi)
  upright: PDFFont;     // Times-Roman — for numbers, operators (mn, some mo)
  symbol: PDFFont;      // Symbol — for Greek + math symbols
  size: number;
  color: RGB;
}

export async function embedMathFonts(doc: PDFDocument, size: number): Promise<MathFonts> {
  return {
    italic: wrapFont(await doc.embedFont(StandardFonts.TimesRomanItalic)),
    upright: wrapFont(await doc.embedFont(StandardFonts.TimesRoman)),
    // Symbol font uses its own encoding (not WinAnsi). Wrapping it via the
    // WinAnsi-probe sanitizer would nuke the special glyphs (integral, sum,
    // Greek letters) since pdf-lib's encodeText() rejects them as raw chars.
    // Trust the SYMBOL_MAP lookup and pass through unfiltered.
    symbol: await doc.embedFont(StandardFonts.Symbol),
    size,
    color: rgb(0.13, 0.13, 0.13),
  };
}

// Layout box for a sub-expression: width and ascent/descent above/below baseline.
export interface Box {
  width: number;
  ascent: number;
  descent: number;
  // Drawing callback: draw at (x, baseline_y) on the given page.
  draw: (page: import("pdf-lib").PDFPage, x: number, baselineY: number, fonts: MathFonts) => void;
}

// pdf-lib's Symbol font accepts native Unicode codepoints for Greek letters
// and most math symbols (e.g. α=U+03B1, ∫=U+222B, ∑=U+2211, √=U+221A, ∞=U+221E).
// We DON'T need a translation table — we pass the char straight through and
// let pdf-lib's Encoding handle the lookup.
//
// What we still need: a way to know whether a given char should be drawn in
// Symbol font (math glyph) vs the upright/italic text font (letters & digits).
// The Symbol encoding can encode digits and parens, but typographically we
// want digits in Times-Roman so they match prose. So we route ONLY math-y
// chars through Symbol.
const SYMBOL_PREFERRED = new Set<number>([
  // Greek lower
  ...range(0x03b1, 0x03c9), // α..ω (covers most)
  0x03d1, 0x03d5, 0x03d6, 0x03f1, 0x03f5, // variants
  // Greek upper that look distinct
  0x0391, 0x0392, 0x0393, 0x0394, 0x0395, 0x0396, 0x0397, 0x0398,
  0x0399, 0x039a, 0x039b, 0x039c, 0x039d, 0x039e, 0x039f, 0x03a0,
  0x03a1, 0x03a3, 0x03a4, 0x03a5, 0x03a6, 0x03a7, 0x03a8, 0x03a9,
  // Math operators
  0x2200, 0x2202, 0x2203, 0x2205, 0x2207, 0x2208, 0x2209,
  0x220b, 0x220f, 0x2211, 0x2212, 0x2213, 0x2215, 0x2217, 0x2219,
  0x221a, 0x221d, 0x221e, 0x2220, 0x2227, 0x2228, 0x2229, 0x222a,
  0x222b,
  0x2234, 0x223c, 0x2245, 0x2248, 0x2260, 0x2261, 0x2264, 0x2265,
  0x2282, 0x2283, 0x2284, 0x2286, 0x2287, 0x2295, 0x2297,
  0x22a5,
  // Arrows
  0x2190, 0x2191, 0x2192, 0x2193, 0x2194, 0x21d0, 0x21d1, 0x21d2,
  0x21d3, 0x21d4,
  // Special letter-like math
  0x2111, 0x2118, 0x211c, 0x2135, 0x2122, 0x00a9, 0x00ae,
  // Common operators that look better in Times anyway: omit (we keep + - = there)
]);

function range(a: number, b: number): number[] {
  const out: number[] = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}

function shouldUseSymbol(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return SYMBOL_PREFERRED.has(cp);
}

// Pick the right font for a single character.
//   • Greek + math symbols → Symbol font (pdf-lib accepts the Unicode char directly)
//   • Latin letters → italic (if no upright override)
//   • Numbers, punctuation → upright
//   • Anything pdf-lib can't encode in any font → null (caller substitutes "?")
function encodeCharForMath(ch: string, fonts: MathFonts):
  | { font: PDFFont; text: string }
  | null {
  // Try Symbol font for math glyphs.
  if (shouldUseSymbol(ch)) {
    return { font: fonts.symbol, text: ch };
  }
  // ASCII printable & WinAnsi range → ordinary text fonts.
  const code = ch.codePointAt(0)!;
  if (code === 32 || (code >= 33 && code <= 126) || (code >= 160 && code <= 255)) {
    return { font: fonts.upright, text: ch };
  }
  // Last-resort fallback table.
  const fallback = MATH_FALLBACKS[ch];
  if (fallback) {
    return { font: fonts.upright, text: fallback };
  }
  // Math Alphanumeric Symbols (mathbb, mathcal, mathfrak, etc.) → plain Latin.
  const mathAlpha = fallbackForMathAlphanumeric(ch);
  if (mathAlpha) {
    return { font: fonts.upright, text: mathAlpha };
  }
  return null;
}

const MATH_FALLBACKS: Record<string, string> = {
  "–": "-", "—": "-", "…": "...",
  "‘": "'", "’": "'", "“": '"', "”": '"',
  " ": " ", " ": " ", " ": " ", " ": " ", " ": " ",
  // Symbols that Symbol font lacks: transliterate to ASCII
  "ℏ": "h", "ℓ": "l",
  "−": "-",
  "·": ".", "⋅": ".",
  "×": "x", "÷": "/",
};

// Many Math Alphanumeric Symbols (U+1D400 – U+1D7FF) are blackboard-bold,
// script, fraktur, etc. — none of pdf-lib's standard fonts encode them. Map
// each to its plain-Latin equivalent so they at least show up readably.
function fallbackForMathAlphanumeric(ch: string): string | null {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x1d400 || cp > 0x1d7ff) return null;
  // Math Alphanumerics: every alphabet-variant block is 26+26 letters (A-Z then a-z),
  // with a few exceptions. We map by computing offset into the latin range.
  // Each 26-letter block starts at the relevant codepoint and corresponds to
  // the same A..Z or a..z sequence.
  const blocks = [
    [0x1d400, "A"], [0x1d41a, "a"], // mathematical bold
    [0x1d434, "A"], [0x1d44e, "a"], // mathematical italic
    [0x1d468, "A"], [0x1d482, "a"], // bold italic
    [0x1d49c, "A"], [0x1d4b6, "a"], // script
    [0x1d4d0, "A"], [0x1d4ea, "a"], // bold script
    [0x1d504, "A"], [0x1d51e, "a"], // fraktur
    [0x1d538, "A"], [0x1d552, "a"], // double-struck (mathbb)
    [0x1d56c, "A"], [0x1d586, "a"], // bold fraktur
    [0x1d5a0, "A"], [0x1d5ba, "a"], // sans-serif
    [0x1d5d4, "A"], [0x1d5ee, "a"], // bold sans
    [0x1d608, "A"], [0x1d622, "a"], // italic sans
    [0x1d63c, "A"], [0x1d656, "a"], // bold italic sans
    [0x1d670, "A"], [0x1d68a, "a"], // monospace
  ] as const;
  for (const [base, anchor] of blocks) {
    if (cp >= base && cp < base + 26) {
      return String.fromCharCode(anchor.charCodeAt(0) + (cp - base));
    }
  }
  // Math digits 0-9 (multiple blocks)
  const digitBlocks = [0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6];
  for (const base of digitBlocks) {
    if (cp >= base && cp < base + 10) {
      return String.fromCharCode("0".charCodeAt(0) + (cp - base));
    }
  }
  return null;
}

function textBox(text: string, fonts: MathFonts, opts: { italic?: boolean; upright?: boolean } = {}): Box {
  const pieces: Array<{ font: PDFFont; text: string; width: number }> = [];
  let totalW = 0;
  for (const ch of text) {
    const encoded = encodeCharForMath(ch, fonts);
    if (encoded) {
      // Override font for Latin letters when caller requested italic/upright.
      let chosen = encoded.font;
      if (encoded.font === fonts.upright || encoded.font === fonts.italic) {
        if (opts.upright) chosen = fonts.upright;
        else if (opts.italic) chosen = fonts.italic;
        else if (/^[A-Za-z]$/.test(ch)) chosen = fonts.italic;
      }
      const w = chosen.widthOfTextAtSize(encoded.text, fonts.size);
      pieces.push({ font: chosen, text: encoded.text, width: w });
      totalW += w;
    } else {
      // Char can't be encoded by any of our fonts — emit "?" via the upright font.
      const w = fonts.upright.widthOfTextAtSize("?", fonts.size);
      pieces.push({ font: fonts.upright, text: "?", width: w });
      totalW += w;
    }
  }
  const ascent = fonts.size * 0.75;
  const descent = fonts.size * 0.25;
  return {
    width: totalW,
    ascent,
    descent,
    draw: (page, x, y) => {
      let cx = x;
      for (const p of pieces) {
        drawTextSafe(page, p.text, { x: cx, y, font: p.font, size: fonts.size, color: fonts.color });
        cx += p.width;
      }
    },
  };
}

function hSpace(width: number): Box {
  return { width, ascent: 0, descent: 0, draw: () => {} };
}

function joinBoxes(children: Box[], spacing = 0): Box {
  const width = children.reduce((s, c) => s + c.width, 0) + spacing * Math.max(0, children.length - 1);
  const ascent = Math.max(0, ...children.map(c => c.ascent));
  const descent = Math.max(0, ...children.map(c => c.descent));
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, fonts) => {
      let cx = x;
      for (const c of children) {
        c.draw(page, cx, y, fonts);
        cx += c.width + spacing;
      }
    },
  };
}

function fractionBox(num: Box, den: Box, fonts: MathFonts): Box {
  const ruleThickness = 0.5;
  const padTop = 2;
  const padBot = 2;
  const width = Math.max(num.width, den.width) + 4;
  const ascent = num.ascent + num.descent + padTop + ruleThickness / 2 + 2;
  const descent = den.ascent + den.descent + padBot + ruleThickness / 2;
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      // Numerator centered above baseline+gap
      const numX = x + (width - num.width) / 2;
      const numY = y + den.ascent + padBot + ruleThickness / 2 + num.descent + 1;
      num.draw(page, numX, numY, _fonts);
      // Fraction bar at y + (small offset above baseline)
      const ruleY = y + den.ascent + padBot;
      page.drawLine({
        start: { x: x + 1, y: ruleY },
        end: { x: x + width - 1, y: ruleY },
        thickness: ruleThickness,
        color: fonts.color,
      });
      // Denominator below the bar
      const denX = x + (width - den.width) / 2;
      const denY = y - den.descent + 0;
      den.draw(page, denX, denY, _fonts);
    },
  };
}

function supSubBox(base: Box, sup: Box | null, sub: Box | null, fonts: MathFonts): Box {
  const smallScale = 0.7;
  const smallSize = fonts.size * smallScale;
  const supLift = base.ascent * 0.55;
  const subDrop = base.descent + smallSize * 0.3;
  const extraW = Math.max(sup?.width ?? 0, sub?.width ?? 0);
  const width = base.width + extraW + 1;
  const ascent = Math.max(base.ascent, supLift + (sup?.ascent ?? 0));
  const descent = Math.max(base.descent, subDrop + (sub?.descent ?? 0));
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      base.draw(page, x, y, _fonts);
      const subX = x + base.width + 1;
      if (sup) sup.draw(page, subX, y + supLift, _fonts);
      if (sub) sub.draw(page, subX, y - subDrop, _fonts);
    },
  };
}

function overUnderBox(base: Box, over: Box | null, under: Box | null, _fonts: MathFonts): Box {
  // Render limits stacked vertically above/below the base (for ∑, ∫, ∏ in
  // display mode, as well as \overline/\underline).
  const width = Math.max(base.width, over?.width ?? 0, under?.width ?? 0) + 2;
  const overGap = 1;
  const underGap = 1;
  const ascent = base.ascent + (over ? overGap + over.ascent + over.descent : 0);
  const descent = base.descent + (under ? underGap + under.ascent + under.descent : 0);
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, fonts) => {
      const cx = x + width / 2;
      base.draw(page, cx - base.width / 2, y, fonts);
      if (over) {
        const oy = y + base.ascent + overGap + over.descent;
        over.draw(page, cx - over.width / 2, oy, fonts);
      }
      if (under) {
        const uy = y - base.descent - underGap - under.ascent;
        under.draw(page, cx - under.width / 2, uy, fonts);
      }
    },
  };
}

function radicalBox(arg: Box, fonts: MathFonts): Box {
  // Use the Symbol-font "√" glyph at a slightly larger size, then draw an
  // overline above the argument. pdf-lib's Symbol encodes √ directly via
  // its Unicode codepoint (U+221A).
  const enc = "√";
  const radW = fonts.symbol.widthOfTextAtSize(enc, fonts.size * 1.1);
  const overlineThickness = 0.5;
  const width = radW + arg.width + 2;
  const ascent = arg.ascent + 3;
  const descent = arg.descent;
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      drawTextSafe(page, enc, {
        x,
        y: y - fonts.size * 0.05,
        font: fonts.symbol,
        size: fonts.size * 1.1,
        color: fonts.color,
      });
      // Overline above the argument
      page.drawLine({
        start: { x: x + radW, y: y + arg.ascent + 1 },
        end: { x: x + radW + arg.width + 1, y: y + arg.ascent + 1 },
        thickness: overlineThickness,
        color: fonts.color,
      });
      arg.draw(page, x + radW + 1, y, _fonts);
    },
  };
}

function parenBox(inner: Box, fonts: MathFonts, kind: "paren" | "bracket" | "brace" = "paren"): Box {
  const stretch = Math.max(1, (inner.ascent + inner.descent) / fonts.size);
  const fontSize = fonts.size * stretch;
  const open = kind === "bracket" ? "[" : kind === "brace" ? "{" : "(";
  const close = kind === "bracket" ? "]" : kind === "brace" ? "}" : ")";
  const w = fonts.upright.widthOfTextAtSize(open, fontSize);
  const width = inner.width + w * 2 + 2;
  return {
    width,
    ascent: inner.ascent + 2,
    descent: inner.descent + 2,
    draw: (page, x, y, _fonts) => {
      drawTextSafe(page, open, {
        x,
        y: y - fontSize * 0.3,
        font: fonts.upright,
        size: fontSize,
        color: fonts.color,
      });
      inner.draw(page, x + w + 1, y, _fonts);
      drawTextSafe(page, close, {
        x: x + w + 1 + inner.width + 1,
        y: y - fontSize * 0.3,
        font: fonts.upright,
        size: fontSize,
        color: fonts.color,
      });
    },
  };
}

function matrixBox(rows: Box[][], fonts: MathFonts): Box {
  const rowH = rows.map(r => Math.max(...r.map(c => c.ascent + c.descent)));
  const colW = rows[0].map((_, ci) => Math.max(...rows.map(r => r[ci].width)));
  const colGap = 8;
  const rowGap = 4;
  const totalW = colW.reduce((s, w) => s + w, 0) + colGap * (colW.length - 1);
  const totalH = rowH.reduce((s, h) => s + h, 0) + rowGap * (rowH.length - 1);
  const ascent = totalH / 2 + fonts.size * 0.3;
  const descent = totalH / 2 - fonts.size * 0.3;
  return {
    width: totalW,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      let cy = y + ascent;
      for (let ri = 0; ri < rows.length; ri++) {
        cy -= rowH[ri] * 0.55; // approximate baseline within row
        let cx = x;
        for (let ci = 0; ci < rows[ri].length; ci++) {
          const cell = rows[ri][ci];
          const cellX = cx + (colW[ci] - cell.width) / 2;
          cell.draw(page, cellX, cy, _fonts);
          cx += colW[ci] + colGap;
        }
        cy -= rowH[ri] * 0.45 + rowGap;
      }
    },
  };
}

// --- MathML traversal -------------------------------------------------------

interface Elem {
  name: string;
  text: string;
  children: Elem[];
  attrs: Record<string, string>;
}

function domToElem(node: Element): Elem {
  const attrs: Record<string, string> = {};
  for (const a of Array.from(node.attributes)) attrs[a.name] = a.value;
  const children: Elem[] = [];
  let text = "";
  for (const c of Array.from(node.childNodes)) {
    if (c.nodeType === 3 /* text */) {
      text += c.nodeValue ?? "";
    } else if (c.nodeType === 1 /* element */) {
      children.push(domToElem(c as Element));
    }
  }
  return { name: node.localName, text: text.trim(), children, attrs };
}

function layoutNode(el: Elem, fonts: MathFonts): Box {
  switch (el.name) {
    case "math":
    case "mrow":
    case "mstyle":
    case "semantics": {
      // Detect "fenced" pattern: <mo>[</mo> ... <mo>]</mo> or similar.
      // Wrap the middle in a stretchy paren/bracket/brace.
      const kids = el.children;
      if (kids.length >= 2 && isBracketMo(kids[0]) && isBracketMo(kids[kids.length - 1])) {
        const middleEls = kids.slice(1, -1);
        const middle = joinBoxes(middleEls.map(c => layoutNode(c, fonts)));
        const openCh = kids[0].text;
        const closeCh = kids[kids.length - 1].text;
        const kind: "paren" | "bracket" | "brace" =
          openCh === "[" || closeCh === "]" ? "bracket" :
          openCh === "{" || closeCh === "}" ? "brace" : "paren";
        return parenBox(middle, fonts, kind);
      }
      const boxes = kids.map(c => layoutNode(c, fonts));
      return joinBoxes(boxes);
    }
    case "mi":
      return textBox(el.text, fonts, { italic: el.text.length === 1 });
    case "mn":
      return textBox(el.text, fonts, { upright: true });
    case "mo": {
      // Operators get a little spacing for binary use.
      const inner = textBox(el.text, fonts, { upright: true });
      const spaceWide = isBinaryOp(el.text) ? fonts.size * 0.25 : 0;
      if (spaceWide) return joinBoxes([hSpace(spaceWide), inner, hSpace(spaceWide)]);
      return inner;
    }
    case "mtext":
      return textBox(el.text, fonts, { upright: true });
    case "mspace": {
      const w = parseSpace(el.attrs["width"]) ?? fonts.size * 0.2;
      return hSpace(w);
    }
    case "msup": {
      const [base, sup] = el.children.map(c => layoutNode(c, scaledFonts(fonts, c === el.children[1] ? 0.7 : 1)));
      const baseB = layoutNode(el.children[0], fonts);
      return supSubBox(baseB, sup, null, fonts);
    }
    case "msub": {
      const baseB = layoutNode(el.children[0], fonts);
      const sub = layoutNode(el.children[1], scaledFonts(fonts, 0.7));
      return supSubBox(baseB, null, sub, fonts);
    }
    case "msubsup": {
      const baseB = layoutNode(el.children[0], fonts);
      const sub = layoutNode(el.children[1], scaledFonts(fonts, 0.7));
      const sup = layoutNode(el.children[2], scaledFonts(fonts, 0.7));
      return supSubBox(baseB, sup, sub, fonts);
    }
    case "munder": {
      const baseB = layoutNode(el.children[0], fonts);
      const under = layoutNode(el.children[1], scaledFonts(fonts, 0.7));
      return overUnderBox(baseB, null, under, fonts);
    }
    case "mover": {
      const baseB = layoutNode(el.children[0], fonts);
      const over = layoutNode(el.children[1], scaledFonts(fonts, 0.7));
      return overUnderBox(baseB, over, null, fonts);
    }
    case "munderover": {
      const baseB = layoutNode(el.children[0], fonts);
      const under = layoutNode(el.children[1], scaledFonts(fonts, 0.7));
      const over = layoutNode(el.children[2], scaledFonts(fonts, 0.7));
      return overUnderBox(baseB, over, under, fonts);
    }
    case "mfrac": {
      const num = layoutNode(el.children[0], scaledFonts(fonts, 0.85));
      const den = layoutNode(el.children[1], scaledFonts(fonts, 0.85));
      return fractionBox(num, den, fonts);
    }
    case "msqrt": {
      const inner = joinBoxes(el.children.map(c => layoutNode(c, fonts)));
      return radicalBox(inner, fonts);
    }
    case "mroot": {
      // Approximate: just render the radicand (index dropped for v1).
      const inner = layoutNode(el.children[0], fonts);
      return radicalBox(inner, fonts);
    }
    case "mfenced": {
      const inner = joinBoxes(el.children.map(c => layoutNode(c, fonts)));
      const open = el.attrs["open"] ?? "(";
      const close = el.attrs["close"] ?? ")";
      const kind: "paren" | "bracket" | "brace" =
        open === "[" || close === "]" ? "bracket" :
        open === "{" || close === "}" ? "brace" : "paren";
      return parenBox(inner, fonts, kind);
    }
    case "mtable": {
      const rows = el.children
        .filter(r => r.name === "mtr")
        .map(r => r.children.filter(c => c.name === "mtd").map(c => layoutNode(c, fonts)));
      if (rows.length === 0 || rows[0].length === 0) return hSpace(0);
      // Heuristic: matrices coming from \begin{bmatrix} are wrapped in brackets
      // by Temml at the parent level; the bare mtable here is the inside.
      return matrixBox(rows, fonts);
    }
    case "mtr":
    case "mtd":
      return joinBoxes(el.children.map(c => layoutNode(c, fonts)));
    case "mphantom":
      // Reserve space but don't render.
      return joinBoxes(el.children.map(c => layoutNode(c, fonts)));
    case "annotation":
    case "annotation-xml":
      return hSpace(0);
    default:
      // Unknown node — render its text content if any, else recurse.
      if (el.text) return textBox(el.text, fonts);
      return joinBoxes(el.children.map(c => layoutNode(c, fonts)));
  }
}

function scaledFonts(fonts: MathFonts, scale: number): MathFonts {
  return { ...fonts, size: fonts.size * scale };
}

function isBinaryOp(s: string): boolean {
  return /^[+\-=<>≤≥≠≈±∓×÷]$/.test(s);
}

function isBracketMo(el: Elem): boolean {
  if (el.name !== "mo") return false;
  if (el.text.length !== 1) return false;
  return "([{|⟨".includes(el.text) || ")]}|⟩".includes(el.text);
}

function parseSpace(s: string | undefined): number | null {
  if (!s) return null;
  const m = s.match(/^([\d.]+)(em|px|mu|pt)?$/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  switch (m[2] ?? "em") {
    case "em": return v * 10; // approx
    case "px": return v;
    case "pt": return v;
    case "mu": return v * 1.8;
    default: return v;
  }
}

// --- Public entry -----------------------------------------------------------

export function layoutMathFromMathML(mathmlStr: string, fonts: MathFonts): Box | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(mathmlStr, "text/html");
  } catch (err) {
    if (typeof console !== "undefined") console.warn("[Lossless] math parse fail:", err);
    return null;
  }
  const math = doc.querySelector("math");
  if (!math) {
    if (typeof console !== "undefined") {
      console.warn("[Lossless] math element not found in:", mathmlStr.slice(0, 200));
    }
    return null;
  }
  const root = domToElem(math);
  try {
    return layoutNode(root, fonts);
  } catch (err) {
    if (typeof console !== "undefined") console.warn("[Lossless] math layout throw:", err);
    return null;
  }
}
