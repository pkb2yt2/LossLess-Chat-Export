// Page-layout helper for pdf-lib. Tracks a cursor through the document
// and exposes primitives for advancing y, breaking pages, and drawing.

import { PDFDocument, PDFFont, PDFPage, rgb, StandardFonts, type RGB } from "pdf-lib";

export interface Theme {
  body: PDFFont;
  bodyBold: PDFFont;
  bodyItalic: PDFFont;
  bodyBoldItalic: PDFFont;
  mono: PDFFont;
  monoBold: PDFFont;
  monoItalic: PDFFont;
  symbol: PDFFont;       // For Greek + math glyphs that body can't draw.
  fg: RGB;
  muted: RGB;
  link: RGB;
  rule: RGB;
  codeBg: RGB;
  quoteBg: RGB;
  pageWidth: number;
  pageHeight: number;
  margin: number;
  lineHeight: number;
  fontSize: number;
}

export interface Cursor {
  doc: PDFDocument;
  page: PDFPage;
  x: number;
  y: number;
  theme: Theme;
}

export async function makeCursor(): Promise<Cursor> {
  const doc = await PDFDocument.create();
  const body = wrapFont(await doc.embedFont(StandardFonts.Helvetica));
  const bodyBold = wrapFont(await doc.embedFont(StandardFonts.HelveticaBold));
  const bodyItalic = wrapFont(await doc.embedFont(StandardFonts.HelveticaOblique));
  const bodyBoldItalic = wrapFont(await doc.embedFont(StandardFonts.HelveticaBoldOblique));
  const mono = wrapFont(await doc.embedFont(StandardFonts.Courier));
  const monoBold = wrapFont(await doc.embedFont(StandardFonts.CourierBold));
  const monoItalic = wrapFont(await doc.embedFont(StandardFonts.CourierOblique));
  // Symbol font for Greek/math glyphs in PROSE text. We don't wrap it because
  // wrapFont's WinAnsi-probe sanitizer would reject Symbol's special glyphs.
  const symbol = await doc.embedFont(StandardFonts.Symbol);
  const pageWidth = 595.28; // A4
  const pageHeight = 841.89;
  const margin = 56;
  const theme: Theme = {
    body, bodyBold, bodyItalic, bodyBoldItalic,
    mono, monoBold, monoItalic, symbol,
    fg: rgb(0.13, 0.13, 0.13),
    muted: rgb(0.45, 0.45, 0.45),
    link: rgb(0.1, 0.45, 0.91),
    rule: rgb(0.85, 0.85, 0.85),
    codeBg: rgb(0.96, 0.97, 0.98),
    quoteBg: rgb(0.95, 0.95, 0.95),
    pageWidth, pageHeight, margin,
    lineHeight: 14, fontSize: 11,
  };
  const page = doc.addPage([pageWidth, pageHeight]);
  return { doc, page, x: margin, y: pageHeight - margin, theme };
}

export function moveDown(cursor: Cursor, step: number) {
  cursor.y -= step;
  if (cursor.y < cursor.theme.margin) {
    cursor.page = cursor.doc.addPage([cursor.theme.pageWidth, cursor.theme.pageHeight]);
    cursor.y = cursor.theme.pageHeight - cursor.theme.margin;
  }
}

export function newline(cursor: Cursor, h?: number) {
  const step = h ?? cursor.theme.lineHeight;
  moveDown(cursor, step);
  cursor.x = cursor.theme.margin;
}

export function contentWidth(cursor: Cursor) {
  return cursor.theme.pageWidth - cursor.theme.margin * 2;
}

// Wrap a pdf-lib font so encodeText() / widthOfTextAtSize() never throw on
// unencodable codepoints. Internally we probe each char and substitute "?"
// for any that the embedder rejects. This is the LAST line of defense — if
// any caller passes raw Unicode that the font can't render, we don't crash.
export function wrapFont(font: PDFFont): PDFFont {
  type Embedder = { encodeText: (s: string) => unknown };
  const fAny = font as unknown as {
    encodeText: (s: string) => unknown;
    widthOfTextAtSize: (s: string, n: number) => number;
    embedder?: Embedder;
  };
  const origEncode = fAny.encodeText.bind(fAny);
  const origWidth = fAny.widthOfTextAtSize.bind(fAny);

  // Cache per-font sanitized strings to avoid re-probing on every call.
  const cache = new Map<string, string>();
  const sanitize = (s: string): string => {
    const cached = cache.get(s);
    if (cached !== undefined) return cached;
    try {
      origEncode(s);
      cache.set(s, s);
      return s;
    } catch {
      let out = "";
      for (const ch of s) {
        try {
          origEncode(ch);
          out += ch;
        } catch {
          out += "?";
        }
      }
      cache.set(s, out);
      return out;
    }
  };

  fAny.encodeText = (s: string) => origEncode(sanitize(s));
  fAny.widthOfTextAtSize = (s: string, n: number) => origWidth(sanitize(s), n);
  return font;
}

// Codepoints we PREFER to draw via the Symbol font even when they appear in
// prose context. The Times/Helvetica fonts can't render any of these. Keep in
// sync conceptually with SYMBOL_PREFERRED in math-render.ts. Anything not in
// this set goes through the normal sanitize → ASCII transliteration path.
const PROSE_SYMBOL_PREFERRED = new Set<number>([
  // Greek lowercase (Symbol supports all 24)
  0x03b1, 0x03b2, 0x03b3, 0x03b4, 0x03b5, 0x03b6, 0x03b7, 0x03b8,
  0x03b9, 0x03ba, 0x03bb, 0x03bc, 0x03bd, 0x03be, 0x03bf, 0x03c0,
  0x03c1, 0x03c3, 0x03c4, 0x03c5, 0x03c6, 0x03c7, 0x03c8, 0x03c9,
  0x03c2,
  // Greek uppercase (Symbol supports all 24)
  0x0391, 0x0392, 0x0393, 0x0394, 0x0395, 0x0396, 0x0397, 0x0398,
  0x0399, 0x039a, 0x039b, 0x039c, 0x039d, 0x039e, 0x039f, 0x03a0,
  0x03a1, 0x03a3, 0x03a4, 0x03a5, 0x03a6, 0x03a7, 0x03a8, 0x03a9,
  // Greek variants
  0x03d1, 0x03d2, 0x03d5, 0x03d6,
  // Math operators Symbol covers
  0x2200, 0x2202, 0x2203, 0x2205, 0x2207, 0x2208, 0x2209,
  0x220f, 0x2211, 0x2212, 0x221a, 0x221d, 0x221e, 0x2220,
  0x2227, 0x2228, 0x2229, 0x222a, 0x222b,
  0x2234, 0x223c, 0x2245, 0x2248, 0x2260, 0x2261, 0x2264, 0x2265,
  0x2282, 0x2283, 0x2286, 0x2287, 0x2295, 0x2297, 0x22a5,
  // Arrows Symbol covers
  0x2190, 0x2191, 0x2192, 0x2193, 0x2194,
  0x21d0, 0x21d1, 0x21d2, 0x21d3, 0x21d4,
  // Letter-like Symbol covers
  0x2111, 0x2118, 0x211c, 0x2135,
]);

// Substitute table for codepoints Symbol can't draw but a similar one CAN.
const PROSE_SYMBOL_SUBSTITUTE: Record<string, string> = {
  // Variant Greek → standard
  "ϵ": "ε", "ϱ": "ρ",
  // Long arrows → short
  "⟶": "→", "⟵": "←", "⟷": "↔",
  "⟹": "⇒", "⟸": "⇐", "⟺": "⇔",
};

function proseFontFor(ch: string, theme: Theme): PDFFont | null {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (PROSE_SYMBOL_PREFERRED.has(cp)) return theme.symbol;
  return null;
}

export function safeDrawText(
  cursor: Cursor,
  text: string,
  opts: { x?: number; y?: number; font: PDFFont; size: number; color: RGB }
) {
  // pdf-lib throws `options.x must be of type number, but was actually of
  // type NaN` if we ever pass NaN. Guard at the entry: if x/y/size are not
  // finite we substitute safe defaults and log a stack so the call site is
  // identifiable. Better a slightly mis-placed glyph than a crashed export.
  let startX = opts.x ?? cursor.x;
  let y = opts.y ?? cursor.y;
  let size = opts.size;
  if (!Number.isFinite(startX) || !Number.isFinite(y) || !Number.isFinite(size)) {
    console.warn(
      `[Lossless] safeDrawText non-finite coords: x=${startX} y=${y} size=${size} text=${JSON.stringify(text.slice(0, 40))}`,
      new Error("trace").stack,
    );
    if (!Number.isFinite(startX)) startX = cursor.theme.margin;
    if (!Number.isFinite(y)) y = cursor.y;
    if (!Number.isFinite(size)) size = cursor.theme.fontSize;
  }
  // Apply substitute table first so variants map to draw-able codepoints.
  let pre = "";
  for (const ch of text) {
    pre += PROSE_SYMBOL_SUBSTITUTE[ch] ?? ch;
  }
  // Split into runs of (font, text). Default font is opts.font; Greek/math
  // chars go to the Symbol font. Adjacent same-font chars are merged.
  type Run = { font: PDFFont; text: string };
  const runs: Run[] = [];
  let curFont: PDFFont = opts.font;
  let curBuf = "";
  for (const ch of pre) {
    const symFont = proseFontFor(ch, cursor.theme);
    const wanted = symFont ?? opts.font;
    if (wanted !== curFont && curBuf.length > 0) {
      runs.push({ font: curFont, text: curBuf });
      curBuf = "";
    }
    curFont = wanted;
    curBuf += ch;
  }
  if (curBuf.length > 0) runs.push({ font: curFont, text: curBuf });

  // Draw each run with its own font, advancing x.
  let cx = startX;
  for (const run of runs) {
    let s = run.font === cursor.theme.symbol ? run.text : sanitizeWinAnsi(run.text);
    // Final guard: per-char encoding probe.
    try {
      run.font.encodeText(s);
    } catch {
      let rescued = "";
      for (const ch of s) {
        try { run.font.encodeText(ch); rescued += ch; }
        catch { rescued += "?"; }
      }
      s = rescued;
    }
    // Width can return NaN if widthOfTextAtSize hits an exotic glyph (or if
    // an upstream patched font sneaks through). Treat NaN-width as 0 and
    // keep going — otherwise every subsequent draw on this line is NaN.
    if (!Number.isFinite(cx)) {
      console.warn(`[Lossless] safeDrawText: cx went non-finite while drawing ${JSON.stringify(s.slice(0, 40))}`);
      cx = startX;
    }
    cursor.page.drawText(s, { x: cx, y, font: run.font, size, color: opts.color });
    const w = run.font.widthOfTextAtSize(s, size);
    cx += Number.isFinite(w) ? w : 0;
  }
}

// WinAnsi covers 0x00–0xFF. For Unicode chars outside that range we either
// transliterate to ASCII via FALLBACKS or substitute "?". (Math contexts go
// through math-render.ts which uses the Symbol font for Greek/math glyphs.)
const FALLBACKS: Record<string, string> = {};
{
  // Punctuation
  const pairs: Array<[string, string]> = [
    ["–", "-"], ["—", "-"], ["…", "..."],
    ["‘", "'"], ["’", "'"], ["“", '"'], ["”", '"'],
    ["•", "*"], ["↗", "->"], ["·", "-"],
    [" ", " "], [" ", " "], [" ", " "], [" ", " "], [" ", " "],
    // Greek lowercase — transliterate to single-letter ASCII so math
    // expressions like "∀ε > 0" stay readable (vs "∀epsilon > 0").
    // The math typesetting path routes Greek through Symbol font and never
    // hits this table; this is only used for Greek leaking into prose text.
    ["α", "a"], ["β", "b"], ["γ", "g"], ["δ", "d"],
    ["ε", "e"], ["ζ", "z"], ["η", "n"], ["θ", "t"],
    ["ι", "i"], ["κ", "k"], ["λ", "l"], ["μ", "m"],
    ["ν", "v"], ["ξ", "x"], ["π", "p"], ["ρ", "r"],
    ["σ", "s"], ["τ", "t"], ["υ", "u"], ["φ", "f"],
    ["χ", "c"], ["ψ", "y"], ["ω", "w"],
    ["ϵ", "e"], ["ϱ", "r"],  // variants
    // Greek uppercase — same one-letter convention.
    ["Α", "A"], ["Β", "B"], ["Γ", "G"], ["Δ", "D"],
    ["Ε", "E"], ["Ζ", "Z"], ["Η", "N"], ["Θ", "T"],
    ["Ι", "I"], ["Κ", "K"], ["Λ", "L"], ["Μ", "M"],
    ["Ν", "N"], ["Ξ", "X"], ["Π", "P"], ["Ρ", "R"],
    ["Σ", "S"], ["Τ", "T"], ["Υ", "U"], ["Φ", "F"],
    ["Χ", "C"], ["Ψ", "Y"], ["Ω", "W"],
    // Math symbols in prose text
    ["∫", "integral"], ["∑", "sum"], ["∏", "product"],
    ["∂", "d"], ["∞", "infinity"],
    ["≤", "<="], ["≥", ">="], ["≠", "!="], ["≈", "~="],
    ["±", "+/-"], ["×", "x"], ["÷", "/"],
    ["→", "->"], ["←", "<-"], ["↔", "<->"],
    ["⇒", "=>"], ["⇐", "<="], ["⇔", "<=>"],
    ["∈", "in"], ["∉", "not in"], ["⊂", "subset"], ["⊃", "supset"],
    ["∪", "union"], ["∩", "intersect"], ["√", "sqrt"],
    ["ℝ", "R"], ["ℕ", "N"], ["ℤ", "Z"], ["ℚ", "Q"], ["ℂ", "C"],
    ["ℏ", "hbar"], ["ℓ", "l"],
    ["−", "-"], ["⋅", "*"],
    // --- Extended coverage so prose-context math never falls through to "?".
    // Kept conceptually in sync with MATH_FALLBACKS in math-render.ts; we
    // favor readable transliteration here ("integral") rather than glyphs
    // because Times-Roman can't draw math glyphs.
    // Greek variant letters (Symbol-font draw path handles most; these are
    // backup ASCII transliterations for fonts that can't reach Symbol).
    ["ϵ", "e"], ["ϑ", "t"], ["ϰ", "k"], ["ϕ", "f"],
    ["ϱ", "r"], ["ϖ", "p"], ["ς", "s"], ["ϒ", "U"],
    // Primes / quotes
    ["′", "'"], ["″", "''"], ["‴", "'''"], ["⁗", "''''"],
    ["―", "-"],
    // Dagger / double dagger — Hermitian conjugate in physics math (A†),
    // footnote markers in references. ASCII transliteration kept short.
    ["†", "(dag)"], ["‡", "(ddag)"],
    // More invisible/format chars → drop
    ["​", ""], ["‌", ""], ["‍", ""], ["﻿", ""],
    ["⁡", ""], ["⁢", ""], ["⁣", ""], ["⁤", ""],
    // Additional relations
    ["≡", "==="], ["≃", "~="], ["≅", "~="],
    ["≜", ":="], ["≝", ":="], ["≔", ":="],
    ["∓", "-/+"], ["∕", "/"], ["∗", "*"], ["⋆", "*"], ["∘", "o"],
    ["∝", "~"], ["∼", "~"],
    // Operators on a circle/box
    ["⊕", "(+)"], ["⊗", "(x)"], ["⊙", "(.)"],
    ["⊖", "(-)"], ["⊘", "(/)"], ["⊛", "(*)"],
    ["⊞", "[+]"], ["⊟", "[-]"], ["⊠", "[x]"], ["⊡", "[.]"],
    // Big operators
    ["∐", "coproduct"], ["∇", "grad"], ["∆", "delta"],
    // Long arrows
    ["⟶", "->"], ["⟵", "<-"], ["⟷", "<->"],
    ["⟹", "=>"], ["⟸", "<="], ["⟺", "<=>"],
    ["↦", "->"], ["⟼", "->"], ["↩", "<-"], ["↪", "->"],
    ["⇄", "<->"], ["⇆", "<->"], ["⇌", "<->"], ["⇝", "~>"],
    ["↑", "^"], ["↓", "v"], ["↕", "^v"],
    ["⇑", "^^"], ["⇓", "vv"], ["⇕", "^^vv"], ["↘", "->"],
    // Set / logic
    ["∋", "owns"], ["⊆", "subseteq"], ["⊇", "supseteq"],
    ["⊄", "not subset"], ["⊅", "not supset"],
    ["∖", "minus"],
    ["⊤", "T"], ["⊥", "_|_"], ["⟂", "_|_"],
    ["∥", "||"], ["‖", "||"],
    ["∧", "and"], ["∨", "or"], ["¬", "not"],
    ["∀", "forall"], ["∃", "exists"], ["∅", "{}"],
    ["∴", "therefore"], ["∵", "because"],
    ["⊢", "|-"], ["⊨", "|="], ["⊣", "-|"],
    // Roots / fences
    ["∛", "cbrt"], ["∜", "4rt"],
    ["⌊", "|_"], ["⌋", "_|"], ["⌈", "|~"], ["⌉", "~|"],
    ["⟨", "<"], ["⟩", ">"], ["⟦", "[["], ["⟧", "]]"],
    // Letter-like
    ["ℙ", "P"], ["ℍ", "H"], ["ℒ", "L"], ["ℳ", "M"],
    ["ℬ", "B"], ["ℰ", "E"], ["ℱ", "F"], ["ℋ", "H"], ["ℐ", "I"],
    ["℘", "P"], ["ℵ", "aleph"], ["ℜ", "Re"], ["ℑ", "Im"],
    // Superscripts (commonly typed inline)
    ["⁰", "0"], ["¹", "1"], ["²", "2"], ["³", "3"], ["⁴", "4"],
    ["⁵", "5"], ["⁶", "6"], ["⁷", "7"], ["⁸", "8"], ["⁹", "9"],
    ["⁺", "+"], ["⁻", "-"], ["⁼", "="], ["⁽", "("], ["⁾", ")"],
    ["ⁿ", "n"], ["ⁱ", "i"], ["ᵀ", "T"], ["ᵏ", "k"], ["ᵃ", "a"],
    ["ᵇ", "b"], ["ᶜ", "c"], ["ᵈ", "d"], ["ᵉ", "e"], ["ᵍ", "g"],
    ["ʰ", "h"], ["ʲ", "j"], ["ˡ", "l"], ["ᵐ", "m"], ["ᵒ", "o"],
    ["ᵖ", "p"], ["ʳ", "r"], ["ˢ", "s"], ["ᵗ", "t"], ["ᵘ", "u"],
    ["ʷ", "w"], ["ˣ", "x"], ["ʸ", "y"], ["ᶻ", "z"],
    // Subscripts
    ["₀", "0"], ["₁", "1"], ["₂", "2"], ["₃", "3"], ["₄", "4"],
    ["₅", "5"], ["₆", "6"], ["₇", "7"], ["₈", "8"], ["₉", "9"],
    ["₊", "+"], ["₋", "-"], ["₌", "="], ["₍", "("], ["₎", ")"],
    ["ₐ", "a"], ["ₑ", "e"], ["ₕ", "h"], ["ᵢ", "i"], ["ⱼ", "j"],
    ["ₖ", "k"], ["ₗ", "l"], ["ₘ", "m"], ["ₙ", "n"], ["ₒ", "o"],
    ["ₚ", "p"], ["ᵣ", "r"], ["ₛ", "s"], ["ₜ", "t"], ["ᵤ", "u"],
    ["ᵥ", "v"], ["ₓ", "x"],
    // Misc
    ["△", "/\\"], ["▽", "\\/"], ["□", "[]"], ["◊", "<>"],
    ["≪", "<<"], ["≫", ">>"], ["⋘", "<<<"], ["⋙", ">>>"],
    ["≺", "<"], ["≻", ">"], ["⪯", "<="], ["⪰", ">="],
    ["⌀", "diam"], ["∖", "\\"],
    ["⋯", "..."], ["⋮", ":"], ["⋱", "..."], ["⋰", "..."],
    ["‾", "_"], ["∘", "o"], ["∵", "because"],
    // ── Common emoji used in chat content. Map to short ASCII tokens so
    // status badges, callouts, and bullet decorations remain meaningful
    // instead of rendering as "?". Variation selectors (U+FE0F) that
    // follow these are dropped silently by sanitizeWinAnsi.
    ["✅", "[OK]"], ["✔", "[OK]"], ["✔️", "[OK]"], ["☑", "[x]"], ["☑️", "[x]"],
    ["❌", "[X]"], ["✖", "[X]"], ["✗", "[X]"], ["✘", "[X]"],
    ["⚠", "[!]"], ["⚠️", "[!]"], ["🚨", "[!!]"], ["❗", "[!]"], ["❕", "[!]"],
    ["❓", "[?]"], ["❔", "[?]"],
    ["ℹ", "[i]"], ["ℹ️", "[i]"], ["💡", "[idea]"],
    ["🔬", "[lab]"], ["🧪", "[test]"], ["🧬", "[dna]"], ["🔭", "[obs]"],
    ["🔥", "[hot]"], ["⭐", "[*]"], ["🌟", "[*]"], ["✨", "[*]"],
    ["🎉", "[!]"], ["🎊", "[!]"], ["🏆", "[trophy]"], ["🥇", "[1st]"],
    ["🚀", "[rocket]"], ["⚡", "[bolt]"], ["💥", "[bang]"],
    ["📌", "[pin]"], ["📍", "[pin]"], ["🔒", "[lock]"], ["🔓", "[unlock]"],
    ["🔑", "[key]"], ["🔍", "[search]"], ["🔎", "[search]"],
    ["📝", "[note]"], ["📋", "[clip]"], ["📎", "[clip]"], ["📁", "[dir]"],
    ["📂", "[dir]"], ["📄", "[doc]"], ["📊", "[chart]"], ["📈", "[up]"],
    ["📉", "[down]"], ["📅", "[date]"], ["📆", "[date]"], ["🕐", "[time]"],
    ["⏰", "[time]"], ["⏱", "[timer]"], ["⏳", "[wait]"], ["⌛", "[wait]"],
    ["💾", "[save]"], ["💿", "[disc]"], ["📦", "[pkg]"], ["🛠", "[tool]"],
    ["🛠️", "[tool]"], ["🔧", "[tool]"], ["🔨", "[hammer]"], ["⚙", "[gear]"],
    ["⚙️", "[gear]"], ["🐛", "[bug]"], ["🐞", "[bug]"],
    ["✏", "[edit]"], ["✏️", "[edit]"], ["✍", "[write]"], ["✍️", "[write]"],
    // Box-drawing characters used in ASCII tables/trees
    ["─", "-"], ["━", "="], ["│", "|"], ["┃", "|"],
    ["┌", "+"], ["┐", "+"], ["└", "+"], ["┘", "+"],
    ["├", "+"], ["┤", "+"], ["┬", "+"], ["┴", "+"], ["┼", "+"],
    ["╭", "+"], ["╮", "+"], ["╰", "+"], ["╯", "+"],
    ["═", "="], ["║", "||"], ["╔", "+"], ["╗", "+"],
    ["╚", "+"], ["╝", "+"], ["╠", "+"], ["╣", "+"],
    ["╦", "+"], ["╩", "+"], ["╬", "+"],
    // Geometric / decorative shapes commonly used inline
    ["■", "[#]"], ["▪", "*"], ["▫", "."], ["▲", "/\\"], ["▼", "\\/"],
    ["▶", ">"], ["▷", ">"], ["◀", "<"], ["◁", "<"],
    ["●", "*"], ["○", "o"], ["◯", "o"], ["◆", "<>"], ["◇", "<>"],
    ["★", "*"], ["☆", "*"], ["✦", "*"], ["✧", "*"], ["✪", "*"],
    ["♠", "(s)"], ["♥", "(h)"], ["♦", "(d)"], ["♣", "(c)"],
    // Misc symbols sometimes used in headings/captions
    ["☀", "[sun]"], ["☁", "[cloud]"], ["☂", "[umbrella]"],
    ["☘", "[clover]"], ["♻", "[recycle]"], ["♻️", "[recycle]"],
    ["©", "(c)"], ["®", "(R)"], ["™", "(TM)"],
    // Currency signs outside WinAnsi ($, £, ¥, ¢ are encoded natively).
    ["₹", "Rs"], ["€", "EUR"], ["₽", "Rub"], ["₩", "Won"], ["₪", "ILS"],
    ["₫", "VND"], ["₱", "PHP"], ["₺", "TRY"], ["฿", "THB"], ["₦", "NGN"], ["₴", "UAH"],
  ];
  for (const [k, v] of pairs) FALLBACKS[k] = v;
}

export function sanitizeWinAnsi(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126)) {
      out += ch;
    } else if (code >= 160 && code <= 255) {
      out += ch;
    } else if (FALLBACKS[ch] !== undefined) {
      out += FALLBACKS[ch];
    } else if (isInvisibleModifier(code)) {
      // Variation selectors (U+FE00–U+FE0F), zero-width joiners, skin-tone
      // modifiers, regional indicators — drop silently. These are presentation
      // hints; standalone they'd render as "?" with no useful meaning.
    } else {
      out += "?";
    }
  }
  return out;
}

function isInvisibleModifier(code: number): boolean {
  // Variation selectors (VS1–VS16): U+FE00–U+FE0F
  if (code >= 0xfe00 && code <= 0xfe0f) return true;
  // Variation selectors supplement: U+E0100–U+E01EF
  if (code >= 0xe0100 && code <= 0xe01ef) return true;
  // Zero-width joiner / non-joiner
  if (code === 0x200c || code === 0x200d) return true;
  // Emoji skin-tone modifiers (Fitzpatrick): U+1F3FB–U+1F3FF
  if (code >= 0x1f3fb && code <= 0x1f3ff) return true;
  // Tag characters (used in emoji subdivision flags): U+E0020–U+E007F
  if (code >= 0xe0020 && code <= 0xe007f) return true;
  return false;
}
