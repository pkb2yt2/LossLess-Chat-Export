// KaTeX font loading + pdf-lib embedding.
//
// We bundle a subset of KaTeX's TTF fonts and embed them in the PDF so math
// glyphs render with the same shapes/metrics as KaTeX's HTML output.

import type { PDFDocument, PDFFont } from "pdf-lib";

// Vite handles ?url imports for static assets — these resolve to file paths
// inside the extension bundle that we fetch at runtime.
import urlMain from "../../assets/fonts/katex/KaTeX_Main-Regular.ttf?url";
import urlMainBold from "../../assets/fonts/katex/KaTeX_Main-Bold.ttf?url";
import urlMainItalic from "../../assets/fonts/katex/KaTeX_Main-Italic.ttf?url";
import urlMathItalic from "../../assets/fonts/katex/KaTeX_Math-Italic.ttf?url";
import urlMathBoldItalic from "../../assets/fonts/katex/KaTeX_Math-BoldItalic.ttf?url";
import urlAms from "../../assets/fonts/katex/KaTeX_AMS-Regular.ttf?url";
import urlCal from "../../assets/fonts/katex/KaTeX_Caligraphic-Regular.ttf?url";
import urlFrak from "../../assets/fonts/katex/KaTeX_Fraktur-Regular.ttf?url";
import urlSans from "../../assets/fonts/katex/KaTeX_SansSerif-Regular.ttf?url";
import urlScript from "../../assets/fonts/katex/KaTeX_Script-Regular.ttf?url";
import urlSize1 from "../../assets/fonts/katex/KaTeX_Size1-Regular.ttf?url";
import urlSize2 from "../../assets/fonts/katex/KaTeX_Size2-Regular.ttf?url";
import urlSize3 from "../../assets/fonts/katex/KaTeX_Size3-Regular.ttf?url";
import urlSize4 from "../../assets/fonts/katex/KaTeX_Size4-Regular.ttf?url";

export type KaTeXFontName =
  | "Main-Regular" | "Main-Bold" | "Main-Italic"
  | "Math-Italic" | "Math-BoldItalic"
  | "AMS-Regular"
  | "Caligraphic-Regular" | "Fraktur-Regular"
  | "SansSerif-Regular" | "Script-Regular"
  | "Size1-Regular" | "Size2-Regular" | "Size3-Regular" | "Size4-Regular";

const URLS: Record<KaTeXFontName, string> = {
  "Main-Regular": urlMain,
  "Main-Bold": urlMainBold,
  "Main-Italic": urlMainItalic,
  "Math-Italic": urlMathItalic,
  "Math-BoldItalic": urlMathBoldItalic,
  "AMS-Regular": urlAms,
  "Caligraphic-Regular": urlCal,
  "Fraktur-Regular": urlFrak,
  "SansSerif-Regular": urlSans,
  "Script-Regular": urlScript,
  "Size1-Regular": urlSize1,
  "Size2-Regular": urlSize2,
  "Size3-Regular": urlSize3,
  "Size4-Regular": urlSize4,
};

export interface KaTeXFonts {
  fonts: Map<KaTeXFontName, PDFFont>;
}

// Single shared cache: TTF bytes (per font) live for the offscreen doc's
// lifetime, then PDFFont instances are bound per document.
const fontBytesCache = new Map<KaTeXFontName, Uint8Array>();

async function loadFontBytes(name: KaTeXFontName): Promise<Uint8Array> {
  const cached = fontBytesCache.get(name);
  if (cached) return cached;
  const url = URLS[name];
  // In the extension context, ?url resolves to a chrome-extension:// URL.
  // In Node (test harness) it's a file:// URL. fetch handles both.
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to load font ${name}: ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  fontBytesCache.set(name, bytes);
  return bytes;
}

// Load every KaTeX font into the given PDF document. We embed all of them
// upfront so any glyph can be drawn without further async work mid-layout.
export async function embedKaTeXFonts(doc: PDFDocument): Promise<KaTeXFonts> {
  // pdf-lib needs @pdf-lib/fontkit registered for custom TTFs.
  // Caller is responsible for doc.registerFontkit(fontkit) before calling.
  const fonts = new Map<KaTeXFontName, PDFFont>();
  const names = Object.keys(URLS) as KaTeXFontName[];
  // Parallel byte loads, sequential embedding (pdf-lib is sync after bytes).
  const byteList = await Promise.all(names.map(loadFontBytes));
  for (let i = 0; i < names.length; i++) {
    const f = await doc.embedFont(byteList[i], { subset: true });
    fonts.set(names[i], f);
  }
  return { fonts };
}

export function getFont(katex: KaTeXFonts, name: KaTeXFontName): PDFFont {
  const f = katex.fonts.get(name);
  if (!f) throw new Error(`KaTeX font ${name} not loaded`);
  return f;
}
