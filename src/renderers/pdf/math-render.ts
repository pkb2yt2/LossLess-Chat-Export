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
  // Coordinate guard: pdf-lib throws hard on NaN/Infinity in x/y/size. Any
  // upstream arithmetic mishap in the math layout would cascade here and
  // crash the whole PDF. Skip the draw if coords aren't finite.
  if (!Number.isFinite(opts.x) || !Number.isFinite(opts.y) || !Number.isFinite(opts.size)) {
    console.warn(
      `[Lossless] math drawTextSafe non-finite coords: x=${opts.x} y=${opts.y} size=${opts.size} text=${JSON.stringify(text.slice(0, 40))}`,
    );
    return;
  }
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

// Adobe Symbol font encoding — these are the codepoints we KNOW pdf-lib's
// Symbol font can encode. Anything outside this set must be transliterated
// via SYMBOL_TRANSLITERATE or it'll come back as "?". Source: Adobe Symbol
// Encoding spec + manual verification with pdf-lib.
//
// We deliberately keep this list TIGHT. If a Unicode codepoint isn't in the
// Adobe Symbol encoding, even if it "looks like" a Greek letter or math
// operator, Symbol can't draw it.
const SYMBOL_PREFERRED = new Set<number>([
  // Greek lowercase (Symbol covers all 24 + a few variants)
  ...range(0x03b1, 0x03c9), // α..ω
  0x03d1, 0x03d2, 0x03d5, 0x03d6, // ϑ ϒ ϕ ϖ
  // Greek uppercase (Symbol covers all 24)
  0x0391, 0x0392, 0x0393, 0x0394, 0x0395, 0x0396, 0x0397, 0x0398,
  0x0399, 0x039a, 0x039b, 0x039c, 0x039d, 0x039e, 0x039f, 0x03a0,
  0x03a1, 0x03a3, 0x03a4, 0x03a5, 0x03a6, 0x03a7, 0x03a8, 0x03a9,
  // Math operators that Symbol encodes
  0x2200, // ∀
  0x2202, // ∂
  0x2203, // ∃
  0x2205, // ∅
  0x2207, // ∇
  0x2208, // ∈
  0x2209, // ∉
  0x220b, // ∋
  0x220f, // ∏
  0x2211, // ∑
  0x2212, // −  (true minus)
  0x2215, // ∕
  0x2217, // ∗
  0x2219, // ∙
  0x221a, // √
  0x221d, // ∝
  0x221e, // ∞
  0x2220, // ∠
  0x2227, // ∧
  0x2228, // ∨
  0x2229, // ∩
  0x222a, // ∪
  0x222b, // ∫
  0x2234, // ∴
  0x223c, // ∼
  0x2245, // ≅
  0x2248, // ≈
  0x2260, // ≠
  0x2261, // ≡
  0x2264, // ≤
  0x2265, // ≥
  0x2282, // ⊂
  0x2283, // ⊃
  0x2286, // ⊆
  0x2287, // ⊇
  0x2295, // ⊕
  0x2297, // ⊗
  0x22a5, // ⊥
  // Arrows
  0x2190, 0x2191, 0x2192, 0x2193, 0x2194, // ← ↑ → ↓ ↔
  0x21d0, 0x21d1, 0x21d2, 0x21d3, 0x21d4, // ⇐ ⇑ ⇒ ⇓ ⇔
  // Letter-like
  0x2111, // ℑ
  0x2118, // ℘
  0x211c, // ℜ
  0x2135, // ℵ
  0x2122, // ™
  0x00a9, 0x00ae, // © ®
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

// Symbol-encodable substitutes for Unicode codepoints that LOOK like math but
// can't be drawn by pdf-lib's Symbol font. Routed to Symbol with this glyph
// instead of falling through to ASCII transliteration. The substitution loses
// "long" vs "short" arrow distinction, but a real glyph beats `<=>` ASCII.
const SYMBOL_SUBSTITUTE: Record<string, string> = {
  // Long arrows → short equivalents (Symbol has the short forms)
  "⟶": "→", "⟵": "←", "⟷": "↔",
  "⟹": "⇒", "⟸": "⇐", "⟺": "⇔",
  "⟼": "→", "⟻": "←",
  // Variant Greek letters that Symbol can't encode → their standard form.
  // Temml lowers `\epsilon` to U+03F5 (lunate) and `\varrho` to U+03F1 —
  // both fail in Symbol but the standard ε/ρ work fine.
  "ϵ": "ε",   // U+03F5 → U+03B5
  "ϱ": "ρ",   // U+03F1 → U+03C1
  // Multi-integral codepoints Symbol can't draw → adjacent single integrals.
  "∬": "∫∫",   // U+222C DOUBLE INTEGRAL
  "∭": "∫∫∫",  // U+222D TRIPLE INTEGRAL
  "∮": "∫",    // U+222E CONTOUR INTEGRAL (no clean substitute — single ∫)
  "∯": "∫∫",   // U+222F SURFACE INTEGRAL
  "∰": "∫∫∫",  // U+2230 VOLUME INTEGRAL
  // Double bar / parallel — Symbol can't draw them; fall back to ASCII via
  // MATH_FALLBACKS (no Symbol-font substitute exists that looks right).
};

// Pick the right font (and possibly substitute text) for a single character.
//
// Priority order:
//   1. Codepoints we KNOW Symbol font encodes → Symbol with the original char
//   2. SYMBOL_SUBSTITUTE — math glyph that Symbol can't draw, but a similar
//      one it CAN draw exists. Use the substitute. Better than ASCII fallback.
//   3. ASCII printable / WinAnsi → upright (Times-Roman)
//   4. MATH_FALLBACKS transliteration table → upright with readable ASCII
//   5. Math Alphanumeric Symbols (𝔸 𝓁 𝖀 etc.) → upright plain Latin
//   6. Anything else → null (caller emits "?")
//
// Critically: order matters. Many codepoints that look like math (⌊ ⌋ ⟨ ⟩)
// are NOT in Adobe Symbol but ARE in MATH_FALLBACKS. The old order routed them
// to Symbol → encoder failed → "?". The new order checks fallbacks first for
// anything not in SYMBOL_PREFERRED, and only emits "?" when truly nothing
// matches.
function encodeCharForMath(ch: string, fonts: MathFonts):
  | { font: PDFFont; text: string }
  | null {
  // 1. Known-good Symbol-font codepoint.
  if (shouldUseSymbol(ch)) {
    return { font: fonts.symbol, text: ch };
  }
  // 2. Symbol-encodable substitute (long arrows → short).
  const subst = SYMBOL_SUBSTITUTE[ch];
  if (subst !== undefined) {
    return { font: fonts.symbol, text: subst };
  }
  // 3. ASCII printable + Latin-1 supplement → ordinary text fonts.
  const code = ch.codePointAt(0)!;
  if (code === 32 || (code >= 33 && code <= 126) || (code >= 160 && code <= 255)) {
    return { font: fonts.upright, text: ch };
  }
  // 4. Math symbol that Symbol can't draw — transliterate to ASCII.
  const fallback = MATH_FALLBACKS[ch];
  if (fallback !== undefined) {
    // Empty-string fallback means "drop the char" (used for combining marks).
    if (fallback === "") return { font: fonts.upright, text: "" };
    return { font: fonts.upright, text: fallback };
  }
  // 5. Math Alphanumeric Symbols (mathbb, mathcal, mathfrak, etc.).
  const mathAlpha = fallbackForMathAlphanumeric(ch);
  if (mathAlpha) {
    return { font: fonts.upright, text: mathAlpha };
  }
  // 6. Unknown.
  return null;
}

// Transliteration table for any math codepoint that Symbol font cannot encode.
// MUST cover everything Temml might emit in MathML — anything not here ends up
// as "?" in the PDF, which looks broken. When in doubt, add a readable ASCII
// surrogate; never let a math char fall through.
//
// Categories below ordered by Unicode block for easy auditing.
const MATH_FALLBACKS: Record<string, string> = {
  // Punctuation
  "–": "-", "—": "-", "…": "...",
  "‘": "'", "’": "'", "“": '"', "”": '"',
  // Dagger / double dagger — Hermitian conjugate in physics (A†) and
  // footnote markers in references sections. Keep the LaTeX name as a
  // compact, unambiguous transliteration (matches style of "QED").
  "†": "(dag)", "‡": "(ddag)",
  // Various Unicode spaces
  " ": " ", " ": " ", " ": " ", " ": " ", " ": " ",
  " ": " ", " ": " ", " ": " ",
  // Letter-like (U+2100 block) that Symbol lacks
  "ℏ": "h",     // h-bar
  "ℓ": "l",     // script l
  "ℂ": "C",     // double-struck letters → plain
  "ℕ": "N", "ℙ": "P", "ℚ": "Q", "ℝ": "R", "ℤ": "Z",
  "ℋ": "H", "ℰ": "E", "ℱ": "F", "ℒ": "L", "ℳ": "M",
  "ℬ": "B", "ℳ": "M",
  // Operators NOT in Adobe Symbol
  "−": "-",        // U+2212 (covered in Symbol, but also map here for fallback)
  "·": ".", "⋅": ".",
  "×": "x", "÷": "/",
  "∕": "/",        // division slash
  "∸": "-",        // dot minus
  "∔": "+",        // dot plus
  "∖": "\\",       // set minus
  "∁": "C",        // complement
  "∎": "QED",      // tombstone
  "∐": "II",       // coproduct
  "⊎": "U+",       // multiset union
  "⊓": "^", "⊔": "v",   // meet/join (lattices)
  "⊕": "(+)", "⊖": "(-)", "⊗": "(x)", "⊘": "(/)", "⊙": "(.)",
  "⊛": "(*)", "⊝": "(-)",
  "⊞": "[+]", "⊟": "[-]", "⊠": "[x]", "⊡": "[.]",
  "⨁": "(+)", "⨂": "(x)", "⨀": "(.)", "⨄": "U+", "⨃": "n+",
  // Relations
  "≜": ":=", "≝": ":=", "≐": "=", "≑": "=", "≒": "=", "≓": "=",
  "≔": ":=", "≕": "=:",
  "≪": "<<", "≫": ">>", "⋘": "<<<", "⋙": ">>>",
  "≦": "<=", "≧": ">=", "≨": "<", "≩": ">",
  "≲": "<~", "≳": ">~", "≶": "<>", "≷": "><",
  "≺": "<", "≻": ">", "≼": "<=", "≽": ">=",
  "⊀": "!<", "⊁": "!>", "⋞": "<=", "⋟": ">=",
  "⊏": "<", "⊐": ">", "⊑": "<=", "⊒": ">=",
  "⋐": "<", "⋑": ">",
  "⊊": "(", "⊋": ")", "⫋": "(", "⫌": ")",
  "⊄": "!sub", "⊅": "!sup", "⊈": "!sube", "⊉": "!supe",
  // Negated relations
  "≁": "!~", "≄": "!~", "≇": "!~", "≉": "!~",
  "≭": "!=", "≮": "!<", "≯": "!>", "≰": "!<=", "≱": "!>=",
  "∤": "!|", "∦": "!||",
  // Logical
  "⇍": "<!=", "⇏": "!=>", "⇎": "<!=>",
  "⊢": "|-", "⊣": "-|", "⊨": "|=", "⊭": "!|=", "⊮": "!|-", "⊯": "!|=",
  "⊤": "T", "⊥": "_|_",
  // Arrows that Symbol lacks
  "↩": "<-", "↪": "->", "↤": "<-", "↦": "->", "↥": "^|", "↧": "v|",
  "↶": "<-", "↷": "->",
  "⇀": "->", "⇁": "->", "↼": "<-", "↽": "<-",
  "⇄": "<->", "⇆": "<->", "⇇": "<<", "⇉": ">>", "⇈": "^^", "⇊": "vv",
  "⇋": "<->", "⇌": "<->",
  "⟵": "<-", "⟶": "->", "⟷": "<->",
  "⟸": "<=", "⟹": "=>", "⟺": "<=>",
  "⟼": "->", "⟻": "<-",
  "⤇": "=>", "⤆": "<=",
  // Geometric shapes used in math
  "△": "/_\\", "▽": "\\_/", "□": "[]", "■": "[#]", "○": "o", "●": "o",
  "◊": "<>", "◇": "<>", "◆": "<>",
  "⋄": ".", "⋆": "*", "★": "*", "✶": "*",
  // Set theory & probability
  "∅": "{}",   // empty set (Symbol HAS this, but keep as fallback)
  "ℙ": "P", "𝔼": "E", "𝕍": "Var",
  // Fences (we ALSO synthesize these with line primitives — see parenBox.
  // These fallbacks are only used when synthesis isn't applicable.)
  "⌊": "|_", "⌋": "_|",
  "⌈": "|~", "⌉": "~|",
  "⟨": "<", "⟩": ">",
  "⟦": "[[", "⟧": "]]",
  "⟪": "<<", "⟫": ">>",
  "‖": "||",
  // Big operators
  "⨆": "U", "⨅": "n", "⨉": "X",
  "⋀": "/\\", "⋁": "\\/", "⋂": "n", "⋃": "U",
  // Misc math
  "ℷ": "g",  // gimel
  "ℶ": "b",  // beth
  "ℸ": "d",  // dalet
  "∂": "d",  // partial — Symbol has this, fallback for safety
  "⨯": "x",  // vector cross product
  "∝": "~",  // proportional (Symbol has it)
  "≀": "wr", // wreath
  // Modifier/combining (these usually attach to a letter — drop them)
  "̸": "", "̄": "", "̂": "", "̃": "", "̌": "", "̇": "",
  // Long dash variants used inline in proofs
  "⸻": "---", "⸺": "--",
  // --- Caught by scripts/stress-math-symbols.mjs --------------------------
  "⊬": "!|-",      // does not prove
  "ϵ": "epsilon",  // lunate epsilon (variant)
  "ϱ": "rho",      // variant rho
  "∬": "II",       // double integral
  "∭": "III",      // triple integral
  "∮": "O",        // contour integral
  "↕": "^v",       // up-down arrow
  "⇝": "~>",       // squiggly arrow
  "⟂": "_|_",      // perp
  "∥": "||",       // parallel
  "≃": "~=",       // asymptotically equal
  "≍": "~",        // asymptotically equivalent
  "⁡": "",    // FUNCTION APPLICATION (invisible)
  "⁢": "",    // INVISIBLE TIMES
  "⁣": "",    // INVISIBLE SEPARATOR
  "⁤": "",    // INVISIBLE PLUS
  "︎": "",    // VARIATION SELECTOR-15 (text-style)
  "️": "",    // VARIATION SELECTOR-16 (emoji-style)
  "⪯": "<=",       // precedes or equal
  "⪰": ">=",       // succeeds or equal
  "⏞": "",         // top brace (used by \overbrace, drop — content stays)
  "⏟": "",         // bottom brace
  "′": "'",        // prime
  "″": "''",       // double prime
  "‴": "'''",      // triple prime
  "⁗": "''''",     // quadruple prime
  "⌀": "diam",     // diameter sign
  "∅": "{}",       // empty set (also fallback — Symbol covers it)
  "∖": "\\",       // set minus
  // Currency symbols that appear in financial math contexts. WinAnsi covers
  // $/£/¥/¢, but not these — transliterate to short ASCII labels.
  "₹": "Rs",       // Indian rupee
  "€": "EUR",      // Euro (in WinAnsi but sometimes lost in math context)
  "₽": "Rub",      // Russian ruble
  "₩": "Won",      // Korean won
  "₪": "ILS",      // New Israeli sheqel
  "₫": "VND",      // Vietnamese dong
  "₱": "PHP",      // Philippine peso
  "₺": "TRY",      // Turkish lira
  "฿": "THB",      // Thai baht
  "₦": "NGN",      // Nigerian naira
  "₴": "UAH",      // Ukrainian hryvnia
  // Combining diacritics (Temml emits as standalone after dropping the host
  // letter in some hat/dot/tilde paths). Drop silently — the letter is drawn
  // separately and these would just stack visually as small marks.
  "˙": "",         // U+02D9 DOT ABOVE
  "˚": "",         // U+02DA RING ABOVE
  "˜": "",         // U+02DC SMALL TILDE
  "ˆ": "",         // U+02C6 MODIFIER LETTER CIRCUMFLEX
  "ˉ": "",         // U+02C9 MODIFIER LETTER MACRON
  "̇": "",         // U+0307 COMBINING DOT ABOVE
  "̈": "",         // U+0308 COMBINING DIAERESIS
  "̃": "",         // U+0303 COMBINING TILDE
  "̂": "",         // U+0302 COMBINING CIRCUMFLEX ACCENT
  "̄": "",         // U+0304 COMBINING MACRON
  "̌": "",         // U+030C COMBINING CARON
  "⃗": "",         // U+20D7 COMBINING RIGHT ARROW ABOVE (vector arrow)
  // --- Ellipses (multiple variants Temml may emit) ----------------------
  "⋯": "...",      // U+22EF MIDLINE HORIZONTAL ELLIPSIS (for sums, sequences)
  "⋮": ":",        // U+22EE VERTICAL ELLIPSIS (matrix continuation)
  "⋱": "...", // U+22F1 DOWN RIGHT DIAGONAL ELLIPSIS
  "⋰": "...", // U+22F0 UP RIGHT DIAGONAL ELLIPSIS
  "‾": "_",        // U+203E OVERLINE
  "∘": "o",        // U+2218 RING OPERATOR
  "∵": "because",  // U+2235 BECAUSE
};

// Many Math Alphanumeric Symbols (U+1D400 – U+1D7FF) are blackboard-bold,
// script, fraktur, etc. — none of pdf-lib's standard fonts encode them. Map
// each to its plain-Latin equivalent so they at least show up readably.
function fallbackForMathAlphanumeric(ch: string): string | null {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x1d400 || cp > 0x1d7ff) return null;
  // Math Alphanumerics: every Latin alphabet-variant block is 26+26 letters,
  // Greek blocks are 24+24 (Α..Ω, α..ω) plus a few extras. Map each block to
  // a plain ASCII/Greek letter — Symbol font can draw Greek but pdf-lib's
  // standard fonts don't include the bold/italic Math Greek codepoints, so we
  // transliterate Greek to Latin (matching FALLBACKS in layout.ts).
  const latinBlocks = [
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
  for (const [base, anchor] of latinBlocks) {
    if (cp >= base && cp < base + 26) {
      return String.fromCharCode(anchor.charCodeAt(0) + (cp - base));
    }
  }
  // Math Greek blocks — uppercase Α..Ω = 24 letters, lowercase α..ω = 24,
  // each block ends with a partial-symbol (∂) and a few extras we ignore.
  // Transliterate each variant Greek letter to a single Latin char, matching
  // FALLBACKS["α"] etc. so rendered math reads cleanly even without Symbol.
  const GREEK_UPPER = "ABGDEZNTIKLMNXOPRSTUFCYW"; // Α=A, Β=B, Γ=G, Δ=D, ...
  const GREEK_LOWER = "abgdezntiklmnxoprstufcyw";
  const greekBlocks = [
    [0x1d6a8, GREEK_UPPER], [0x1d6c2, GREEK_LOWER], // bold Greek
    [0x1d6e2, GREEK_UPPER], [0x1d6fc, GREEK_LOWER], // italic Greek
    [0x1d71c, GREEK_UPPER], [0x1d736, GREEK_LOWER], // bold italic Greek
    [0x1d756, GREEK_UPPER], [0x1d770, GREEK_LOWER], // sans bold Greek
    [0x1d790, GREEK_UPPER], [0x1d7aa, GREEK_LOWER], // sans bold italic Greek
  ] as const;
  for (const [base, letters] of greekBlocks) {
    if (cp >= base && cp < base + letters.length) {
      return letters[cp - base];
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

// Single-char synth: characters that Symbol can't draw but we render via
// line primitives instead of ASCII transliteration. Returns a Box for the char
// or null if no synth exists.
function trySynthChar(ch: string, fonts: MathFonts): Box | null {
  if (ch === "‖" || ch === "∥") {
    // Double vertical bar — drawn as two parallel vertical lines.
    const h = fonts.size;
    const ascent = h * 0.8;
    const descent = h * 0.2;
    const width = Math.max(3, fonts.size * 0.35);
    const thickness = 0.6;
    return {
      width,
      ascent,
      descent,
      draw: (page, x, y) => {
        const x1 = x + width * 0.25;
        const x2 = x + width * 0.75;
        const yTop = y + ascent;
        const yBot = y - descent;
        page.drawLine({ start: { x: x1, y: yBot }, end: { x: x1, y: yTop }, thickness, color: fonts.color });
        page.drawLine({ start: { x: x2, y: yBot }, end: { x: x2, y: yTop }, thickness, color: fonts.color });
      },
    };
  }
  return null;
}

function textBox(text: string, fonts: MathFonts, opts: { italic?: boolean; upright?: boolean } = {}): Box {
  // Fast path: if every char is plain ASCII/Latin-1, no synthesis needed —
  // just pieces. Otherwise we may need to mix font runs and synthesized boxes.
  const synthPieces: Box[] = [];
  let needsSynth = false;
  for (const ch of text) {
    if (trySynthChar(ch, fonts)) { needsSynth = true; break; }
  }
  if (needsSynth) {
    // Build a list of boxes alternating text and synth.
    let buffer = "";
    for (const ch of text) {
      const synth = trySynthChar(ch, fonts);
      if (synth) {
        if (buffer) {
          synthPieces.push(textBoxPlain(buffer, fonts, opts));
          buffer = "";
        }
        synthPieces.push(synth);
      } else {
        buffer += ch;
      }
    }
    if (buffer) synthPieces.push(textBoxPlain(buffer, fonts, opts));
    return joinBoxes(synthPieces);
  }
  return textBoxPlain(text, fonts, opts);
}

function textBoxPlain(text: string, fonts: MathFonts, opts: { italic?: boolean; upright?: boolean } = {}): Box {
  const pieces: Array<{ font: PDFFont; text: string; width: number }> = [];
  let totalW = 0;
  for (const ch of text) {
    const encoded = encodeCharForMath(ch, fonts);
    if (encoded) {
      // Empty-string substitution (e.g. combining diacritics) — skip silently.
      if (encoded.text === "") continue;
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
      // Truly unknown codepoint — surface "?" so we know we missed something
      // (rather than dropping silently). Log so we can extend MATH_FALLBACKS.
      if (typeof console !== "undefined") {
        console.warn("[Lossless] unmapped math char:", ch, "U+" + ch.codePointAt(0)?.toString(16));
      }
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
  // Defensive: replace any non-finite child dims with 0 so a single bad node
  // doesn't poison the entire math layout. We log so the upstream offender
  // is identifiable.
  for (const c of children) {
    if (!Number.isFinite(c.width) || !Number.isFinite(c.ascent) || !Number.isFinite(c.descent)) {
      console.warn(
        `[Lossless] math joinBoxes: child has non-finite dims (w=${c.width} a=${c.ascent} d=${c.descent}); clamping to 0`,
      );
      if (!Number.isFinite(c.width)) c.width = 0;
      if (!Number.isFinite(c.ascent)) c.ascent = 0;
      if (!Number.isFinite(c.descent)) c.descent = 0;
    }
  }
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
        if (!Number.isFinite(cx)) {
          console.warn(`[Lossless] math joinBoxes draw: cx non-finite; aborting children`);
          return;
        }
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
  // The fraction is drawn relative to text baseline y:
  //   • Fraction bar at:   y + barOffset, where barOffset = den.ascent + padBot
  //   • Numerator baseline: y + barOffset + ruleThickness/2 + num.descent + 1
  //   • Denominator baseline: y - den.descent
  // From those, the actual top is num baseline + num.ascent, and the actual
  // bottom is den baseline - den.descent.
  // Fraction layout relative to text baseline y:
  //   • Fraction bar at y + barOffset (barOffset = den.ascent + padBot)
  //   • Numerator baseline at y + numBaselineY, so num TOP is at
  //     y + numBaselineY + num.ascent
  //   • Denominator baseline at y - den.descent, so den BOTTOM is at
  //     y - den.descent - den.descent = y - 2*den.descent
  const barOffset = den.ascent + padBot;
  const numBaselineY = barOffset + ruleThickness / 2 + num.descent + 1;
  const ascent = numBaselineY + num.ascent;
  const descent = 2 * den.descent;
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      // Numerator centered above baseline+gap
      const numX = x + (width - num.width) / 2;
      const numY = y + numBaselineY;
      num.draw(page, numX, numY, _fonts);
      // Fraction bar
      const ruleY = y + barOffset;
      page.drawLine({
        start: { x: x + 1, y: ruleY },
        end: { x: x + width - 1, y: ruleY },
        thickness: ruleThickness,
        color: fonts.color,
      });
      // Denominator below the bar
      const denX = x + (width - den.width) / 2;
      const denY = y - den.descent;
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

type BracketKind = "paren" | "bracket" | "brace" | "floor" | "ceil" | "angle" | "bar" | "dbar";

// One-sided bracket (used for cases — a single `{` on the left of stacked
// equations, with nothing on the right). Renders the stretched bracket on
// only one side.
function halfBracketBox(
  inner: Box,
  fonts: MathFonts,
  kind: BracketKind,
  side: "left" | "right"
): Box {
  // Braces need a wider bulge than square brackets to be visible. A 3pt-wide
  // synth brace is invisible at typical font sizes — give curly braces ~60%
  // of font size for the side width, but keep brackets and bars compact.
  const sideW = kind === "brace"
    ? Math.max(8, fonts.size * 0.6)
    : Math.max(6, fonts.size * 0.5);
  const lineThickness = 0.6;
  const pad = 2;
  const ascent = inner.ascent + pad;
  const descent = inner.descent + pad;
  const width = inner.width + sideW + 2;
  return {
    width,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      const yTop = y + inner.ascent + pad;
      const yBot = y - inner.descent - pad;
      if (side === "left") {
        drawSynthBracket(page, x, yTop, yBot, sideW, kind, "open", lineThickness, fonts.color);
        inner.draw(page, x + sideW + 2, y, _fonts);
      } else {
        inner.draw(page, x, y, _fonts);
        drawSynthBracket(page, x + inner.width + 2, yTop, yBot, sideW, kind, "close", lineThickness, fonts.color);
      }
    },
  };
}

function parenBox(inner: Box, fonts: MathFonts, kind: BracketKind = "paren"): Box {
  const stretch = Math.max(1, (inner.ascent + inner.descent) / fonts.size);
  const fontSize = fonts.size * stretch;
  // Use font glyphs only when there's NO stretch — at 1× size the font's
  // hinted curves are crisper than what we can draw with primitives.
  // For ANY stretch, switch to synthesized strokes so the line thickness
  // stays constant (a 2× font-stretched `(` has a thick stroke).
  const usesFont = (kind === "paren" || kind === "brace") && stretch < 1.05;
  const open = kind === "bracket" ? "[" : kind === "brace" ? "{" : kind === "paren" ? "(" : "";
  const close = kind === "bracket" ? "]" : kind === "brace" ? "}" : kind === "paren" ? ")" : "";
  // Bracket "side width" — the horizontal space taken by the bracket itself.
  // For synth brackets we want enough width so the top/bottom ticks of
  // floor/ceil and the serifs of square brackets are clearly visible.
  const sideW = usesFont
    ? fonts.upright.widthOfTextAtSize(open || "(", fontSize)
    : Math.max(6, fontSize * 0.5);
  const width = inner.width + sideW * 2 + 2;
  const lineThickness = 0.6;

  // Vertical extent of synthesized brackets.
  //
  // Brackets must enclose the content fully — top must reach `y + inner.ascent`
  // (the highest pixel) and bottom must reach `y - inner.descent` (the lowest).
  // For asymmetric content (fractions whose numerator height differs from
  // denominator), Temml emits ascent/descent already biased so the fraction
  // bar lands near the text baseline + a small math-axis offset. So a simple
  // pad above and below covers everything correctly.
  const pad = 1;
  const topY = (y: number) => y + inner.ascent + pad;
  const botY = (y: number) => y - inner.descent - pad;
  const reportedAscent = inner.ascent + pad;
  const reportedDescent = inner.descent + pad;

  return {
    width,
    // For synthesized fences, report the actual bracket extent; for font-drawn
    // brackets fall back to the inner bbox + small padding.
    ascent: usesFont ? inner.ascent + 2 : reportedAscent,
    descent: usesFont ? inner.descent + 2 : reportedDescent,
    draw: (page, x, y, _fonts) => {
      // Where to place the paren's baseline.
      //
      // pdf-lib's drawText treats `y` as the BASELINE of the glyph. For a
      // 1×-stretch paren around plain text (like O(log N)), the paren's
      // natural baseline should match the surrounding letters — draw at y.
      //
      // For a stretched paren around tall content (like (N/2) with a
      // fraction inside), we want the paren's VISUAL CENTER to sit at the
      // content's vertical midline. A Times Roman paren's optical center
      // sits roughly fontSize × 0.25 above its baseline (the math axis).
      // So baseline = content_midline - fontSize × 0.25.
      const contentMid = (inner.ascent - inner.descent) / 2;
      const parenAxis = fontSize * 0.25;
      const baselineY = stretch > 1.05 ? y + contentMid - parenAxis : y;
      if (usesFont) {
        drawTextSafe(page, open, {
          x,
          y: baselineY,
          font: fonts.upright,
          size: fontSize,
          color: fonts.color,
        });
      } else {
        drawSynthBracket(page, x, topY(y), botY(y), sideW, kind, "open", lineThickness, fonts.color);
      }
      inner.draw(page, x + sideW + 1, y, _fonts);
      const closeX = x + sideW + 1 + inner.width + 1;
      if (usesFont) {
        drawTextSafe(page, close, {
          x: closeX,
          y: baselineY,
          font: fonts.upright,
          size: fontSize,
          color: fonts.color,
        });
      } else {
        drawSynthBracket(page, closeX, topY(y), botY(y), sideW, kind, "close", lineThickness, fonts.color);
      }
    },
  };
}

// Draw floor/ceil/angle/bar brackets using line primitives. pdf-lib's standard
// fonts have no stretchy glyphs for these, and Symbol font lacks them entirely.
function drawSynthBracket(
  page: PDFPage,
  x: number,
  yTop: number,
  yBot: number,
  width: number,
  kind: BracketKind,
  side: "open" | "close",
  thickness: number,
  color: RGB
): void {
  const w = Math.max(2, width);
  // Vertical bar (used by floor/ceil/bar/dbar — full height)
  const vertX = side === "open" ? x + 1 : x + w - 1;
  if (kind === "floor" || kind === "ceil" || kind === "bar" || kind === "bracket") {
    page.drawLine({
      start: { x: vertX, y: yBot },
      end: { x: vertX, y: yTop },
      thickness,
      color,
    });
  }
  if (kind === "bracket") {
    // Square bracket — vertical line PLUS horizontal serifs at top and bottom.
    const tickX1 = side === "open" ? vertX : vertX - (w - 2);
    const tickX2 = side === "open" ? vertX + (w - 2) : vertX;
    page.drawLine({
      start: { x: tickX1, y: yTop },
      end: { x: tickX2, y: yTop },
      thickness,
      color,
    });
    page.drawLine({
      start: { x: tickX1, y: yBot },
      end: { x: tickX2, y: yBot },
      thickness,
      color,
    });
  }
  if (kind === "dbar") {
    // Double-bar (norm ‖x‖)
    page.drawLine({
      start: { x: vertX - 1.5, y: yBot },
      end: { x: vertX - 1.5, y: yTop },
      thickness,
      color,
    });
    page.drawLine({
      start: { x: vertX + 1.5, y: yBot },
      end: { x: vertX + 1.5, y: yTop },
      thickness,
      color,
    });
  }
  if (kind === "floor") {
    // Horizontal tick at the BOTTOM
    const tickX1 = side === "open" ? vertX : vertX - (w - 2);
    const tickX2 = side === "open" ? vertX + (w - 2) : vertX;
    page.drawLine({
      start: { x: tickX1, y: yBot },
      end: { x: tickX2, y: yBot },
      thickness,
      color,
    });
  }
  if (kind === "ceil") {
    // Horizontal tick at the TOP
    const tickX1 = side === "open" ? vertX : vertX - (w - 2);
    const tickX2 = side === "open" ? vertX + (w - 2) : vertX;
    page.drawLine({
      start: { x: tickX1, y: yTop },
      end: { x: tickX2, y: yTop },
      thickness,
      color,
    });
  }
  if (kind === "angle") {
    // Angle bracket — V shape
    const midY = (yTop + yBot) / 2;
    const tipX = side === "open" ? x + 1 : x + w - 1;
    const flatX = side === "open" ? x + w - 1 : x + 1;
    page.drawLine({
      start: { x: tipX, y: midY },
      end: { x: flatX, y: yTop },
      thickness,
      color,
    });
    page.drawLine({
      start: { x: tipX, y: midY },
      end: { x: flatX, y: yBot },
      thickness,
      color,
    });
  }
  // IMPORTANT: pdf-lib's drawSvgPath FLIPS THE Y AXIS internally (SVG
  // Y-down → PDF Y-up). It calls translate(x, y) and scale(1, -1). So path
  // coords must be in SVG convention (Y grows DOWN, origin at top-left
  // relative to the path translate origin), and we pass an explicit (x, y)
  // translate that places the path origin in PDF space. We use (0, yTop) as
  // the translate target so the path's local origin is at the top, and
  // local-Y goes from 0 down to `pathH` (= yTop - yBot).
  if (kind === "paren") {
    const pathH = yTop - yBot;
    // Local coordinates: origin at (0, 0) = top of the path
    // Local X: tipX/bulgeX are still in PDF X space (no flip on X)
    const tipX = side === "open" ? x + w - 1 : x + 1;
    const bulgeX = side === "open" ? x + 1 : x + w - 1;
    const handleLen = pathH * 0.3;
    // SVG path: M start C cp1 cp2 end. Y in path is "down from origin".
    const d =
      `M ${tipX} 0 ` +
      `C ${bulgeX} ${handleLen}, ${bulgeX} ${pathH - handleLen}, ${tipX} ${pathH}`;
    page.drawSvgPath(d, {
      x: 0,
      y: yTop,
      borderColor: color,
      borderWidth: thickness,
    });
  }
  if (kind === "brace") {
    const pathH = yTop - yBot;
    const outerX = side === "open" ? x + 1 : x + w - 1;
    const innerX = side === "open" ? x + w - 1 : x + 1;
    const midX = (outerX + innerX) / 2;
    const handleLen = pathH * 0.25;
    const midLocal = pathH / 2;
    // Top half: starts at top-inner, curves to mid-inner pinch
    const dTop =
      `M ${innerX} 0 ` +
      `C ${outerX} ${handleLen}, ${midX} ${midLocal - handleLen * 0.6}, ${innerX} ${midLocal}`;
    // Bottom half: from mid-inner, curves to bottom-inner
    const dBot =
      `M ${innerX} ${midLocal} ` +
      `C ${midX} ${midLocal + handleLen * 0.6}, ${outerX} ${pathH - handleLen}, ${innerX} ${pathH}`;
    page.drawSvgPath(dTop, { x: 0, y: yTop, borderColor: color, borderWidth: thickness });
    page.drawSvgPath(dBot, { x: 0, y: yTop, borderColor: color, borderWidth: thickness });
  }
}

function matrixBox(rows: Box[][], fonts: MathFonts): Box {
  // Per-row metrics — we want to know each row's own ascent/descent so the
  // matrix knows where each row's baseline goes.
  const rowAsc = rows.map(r => Math.max(...r.map(c => c.ascent)));
  const rowDsc = rows.map(r => Math.max(...r.map(c => c.descent)));
  const rowH = rowAsc.map((a, i) => a + rowDsc[i]);
  const colW = rows[0].map((_, ci) => Math.max(...rows.map(r => r[ci].width)));
  const colGap = 8;
  const rowGap = 4;
  const totalW = colW.reduce((s, w) => s + w, 0) + colGap * (colW.length - 1);
  const totalH = rowH.reduce((s, h) => s + h, 0) + rowGap * (rowH.length - 1);
  // Math axis is ~25% of font size above text baseline. Center the matrix
  // vertically on the math axis so brackets enclose it symmetrically.
  const axisOffset = fonts.size * 0.25;
  const ascent = totalH / 2 + axisOffset;
  const descent = totalH / 2 - axisOffset;
  return {
    width: totalW,
    ascent,
    descent,
    draw: (page, x, y, _fonts) => {
      // Start from the top of the matrix and walk down, placing each row's
      // baseline at the right vertical position.
      let cy = y + ascent;
      for (let ri = 0; ri < rows.length; ri++) {
        // Move down to row's baseline: previous bottom + this row's ascent.
        cy -= rowAsc[ri];
        let cx = x;
        for (let ci = 0; ci < rows[ri].length; ci++) {
          const cell = rows[ri][ci];
          const cellX = cx + (colW[ci] - cell.width) / 2;
          cell.draw(page, cellX, cy, _fonts);
          cx += colW[ci] + colGap;
        }
        // Move past this row's descent + rowGap to set up for next row's top.
        cy -= rowDsc[ri] + rowGap;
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
      const kids = el.children;
      // FULL-wrap fence: <mo>[</mo> ... <mo>]</mo>
      if (kids.length >= 2 && isBracketMo(kids[0]) && isBracketMo(kids[kids.length - 1])) {
        const middleEls = kids.slice(1, -1);
        const middle = joinBoxes(middleEls.map(c => layoutNode(c, fonts)));
        const kind = bracketKindFor(kids[0].text, kids[kids.length - 1].text);
        return parenBox(middle, fonts, kind);
      }
      // CASES: <mo>{</mo> followed by <mtable> with no matching close.
      // Render as a half-brace stretched to the table height.
      if (kids.length >= 2 && isBracketMo(kids[0]) && !isBracketMo(kids[kids.length - 1])) {
        const openCh = kids[0].text;
        if (openCh === "{") {
          const middle = joinBoxes(kids.slice(1).map(c => layoutNode(c, fonts)));
          return halfBracketBox(middle, fonts, "brace", "left");
        }
      }
      // MID-EXPRESSION fences: find paired (...), [...], {...}, |...|.
      // Walk children; when we hit an opening fence-mo, find its match and
      // wrap everything between in a parenBox; emit the rest verbatim.
      return joinBoxes(layoutMrowChildren(kids, fonts));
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
      const baseB = layoutNode(el.children[0], fonts);
      const sup = layoutNode(el.children[1], scaledFonts(fonts, 0.7));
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
      return parenBox(inner, fonts, bracketKindFor(open, close));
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

// Walk an <mrow>'s children, fold matched fence pairs into parenBox calls,
// emit everything else verbatim. Handles common cases like `f(x)`,
// `\mathcal{L}(x^*, \lambda^*)`, `g_i(x^*)`, etc.
function layoutMrowChildren(kids: Elem[], fonts: MathFonts): Box[] {
  const out: Box[] = [];
  let i = 0;
  while (i < kids.length) {
    const child = kids[i];
    // Is this an opening fence?
    if (isOpenFence(child)) {
      const closeIdx = findMatchingClose(kids, i);
      if (closeIdx !== -1) {
        // Recurse into the middle (so nested fences also fold).
        const middleEls = kids.slice(i + 1, closeIdx);
        const middle = joinBoxes(layoutMrowChildren(middleEls, fonts));
        const kind = bracketKindFor(child.text, kids[closeIdx].text);
        out.push(parenBox(middle, fonts, kind));
        i = closeIdx + 1;
        continue;
      }
    }
    out.push(layoutNode(child, fonts));
    i++;
  }
  return out;
}

function isOpenFence(el: Elem): boolean {
  if (el.name !== "mo" && el.name !== "mi") return false;
  return el.text.length === 1 && OPEN_FENCES.includes(el.text);
}

function isCloseFenceFor(el: Elem, openCh: string): boolean {
  if (el.name !== "mo" && el.name !== "mi") return false;
  if (el.text.length !== 1) return false;
  return CLOSE_FENCES.includes(el.text) && fencesMatch(openCh, el.text);
}

function fencesMatch(o: string, c: string): boolean {
  return (
    (o === "(" && c === ")") ||
    (o === "[" && c === "]") ||
    (o === "{" && c === "}") ||
    (o === "⟨" && c === "⟩") ||
    (o === "⌊" && c === "⌋") ||
    (o === "⌈" && c === "⌉") ||
    (o === "|" && c === "|") ||
    (o === "‖" && c === "‖")
  );
}

function findMatchingClose(kids: Elem[], openIdx: number): number {
  const openCh = kids[openIdx].text;
  let depth = 1;
  for (let i = openIdx + 1; i < kids.length; i++) {
    if (isOpenFence(kids[i]) && kids[i].text === openCh && openCh !== "|" && openCh !== "‖") {
      depth++;
    } else if (isCloseFenceFor(kids[i], openCh)) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isBinaryOp(s: string): boolean {
  return /^[+\-=<>≤≥≠≈±∓×÷]$/.test(s);
}

// Characters that can open or close a fence. Order doesn't matter — we infer
// pair direction from where they appear in <mrow>.
const OPEN_FENCES = "([{|⟨⌊⌈‖";
const CLOSE_FENCES = ")]}|⟩⌋⌉‖";

function isBracketMo(el: Elem): boolean {
  // Temml usually emits fence characters as <mo>, but sometimes as <mi> for
  // ambiguous chars like ‖ (it treats it as an identifier). Accept both.
  if (el.name !== "mo" && el.name !== "mi") return false;
  if (el.text.length !== 1) return false;
  return OPEN_FENCES.includes(el.text) || CLOSE_FENCES.includes(el.text);
}

function bracketKindFor(open: string, close: string): BracketKind {
  // The closing char is usually a more reliable signal because Temml emits
  // matching pairs (open + close), but a single-char heuristic on either side
  // is fine since none of these chars overlap categories.
  const o = open || "";
  const c = close || "";
  if (o === "[" || c === "]") return "bracket";
  if (o === "{" || c === "}") return "brace";
  if (o === "⌊" || c === "⌋") return "floor";
  if (o === "⌈" || c === "⌉") return "ceil";
  if (o === "⟨" || c === "⟩") return "angle";
  if (o === "‖" || c === "‖") return "dbar";
  if (o === "|" || c === "|") return "bar";
  return "paren";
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
