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
  const pageWidth = 595.28; // A4
  const pageHeight = 841.89;
  const margin = 56;
  const theme: Theme = {
    body, bodyBold, bodyItalic, bodyBoldItalic,
    mono, monoBold, monoItalic,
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

export function safeDrawText(
  cursor: Cursor,
  text: string,
  opts: { x?: number; y?: number; font: PDFFont; size: number; color: RGB }
) {
  const x = opts.x ?? cursor.x;
  const y = opts.y ?? cursor.y;
  let safe = sanitizeWinAnsi(text);
  // Final guard: ask the font to encode. If anything still fails, probe per
  // char and substitute "?". This is the last line of defense so an export
  // never crashes on an unanticipated codepoint.
  try {
    opts.font.encodeText(safe);
  } catch {
    let rescued = "";
    for (const ch of safe) {
      try {
        opts.font.encodeText(ch);
        rescued += ch;
      } catch {
        rescued += "?";
      }
    }
    safe = rescued;
  }
  cursor.page.drawText(safe, { x, y, font: opts.font, size: opts.size, color: opts.color });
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
    // Greek lowercase
    ["α", "alpha"], ["β", "beta"], ["γ", "gamma"], ["δ", "delta"],
    ["ε", "epsilon"], ["ζ", "zeta"], ["η", "eta"], ["θ", "theta"],
    ["ι", "iota"], ["κ", "kappa"], ["λ", "lambda"], ["μ", "mu"],
    ["ν", "nu"], ["ξ", "xi"], ["π", "pi"], ["ρ", "rho"],
    ["σ", "sigma"], ["τ", "tau"], ["υ", "upsilon"], ["φ", "phi"],
    ["χ", "chi"], ["ψ", "psi"], ["ω", "omega"],
    // Greek uppercase
    ["Α", "Alpha"], ["Β", "Beta"], ["Γ", "Gamma"], ["Δ", "Delta"],
    ["Ε", "Epsilon"], ["Ζ", "Zeta"], ["Η", "Eta"], ["Θ", "Theta"],
    ["Ι", "Iota"], ["Κ", "Kappa"], ["Λ", "Lambda"], ["Μ", "Mu"],
    ["Ν", "Nu"], ["Ξ", "Xi"], ["Π", "Pi"], ["Ρ", "Rho"],
    ["Σ", "Sigma"], ["Τ", "Tau"], ["Υ", "Upsilon"], ["Φ", "Phi"],
    ["Χ", "Chi"], ["Ψ", "Psi"], ["Ω", "Omega"],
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
    } else {
      out += "?";
    }
  }
  return out;
}
