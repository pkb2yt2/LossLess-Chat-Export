// Probe which Unicode codepoints pdf-lib's Symbol font can actually encode.
// SYMBOL_PREFERRED lists what we EXPECT Symbol to encode — this checks reality.
import { PDFDocument, StandardFonts } from "pdf-lib";

const doc = await PDFDocument.create();
const symbol = await doc.embedFont(StandardFonts.Symbol);

const probe = [
  // Greek lowercase
  0x03b1, 0x03b2, 0x03c0, 0x03b8, 0x03bb,
  // Greek uppercase
  0x0394, 0x03a3, 0x03a9,
  // Math operators
  0x2200, 0x2202, 0x2203, 0x2205, 0x2207, 0x2208, 0x2209,
  0x220f, 0x2211, 0x2212, 0x221a, 0x221e, 0x222b,
  0x2227, 0x2228, 0x2229, 0x222a,
  0x2260, 0x2261, 0x2264, 0x2265,
  0x2282, 0x2283, 0x2286, 0x2287,
  0x2295, 0x2297, 0x22a5,
  // Arrows
  0x2190, 0x2192, 0x2194, 0x21d0, 0x21d2, 0x21d4,
  // Letter-like
  0x2111, 0x2118, 0x211c, 0x2135,
  // Suspicious cases
  0x00ac, // ¬ NOT SIGN
  0x2225, // ∥ PARALLEL TO
  0x2226, // ∦ NOT PARALLEL TO
  0x2032, // ′ PRIME
  0x2243, // ≃
  0x2248, // ≈
  0x2245, // ≅
  0x223c, // ∼
];

const works = [];
const broken = [];

for (const cp of probe) {
  const ch = String.fromCodePoint(cp);
  try {
    symbol.encodeText(ch);
    // Also try width-of since some chars encode but have zero width.
    const w = symbol.widthOfTextAtSize(ch, 12);
    if (w > 0) works.push({ cp: "U+" + cp.toString(16), ch });
    else broken.push({ cp: "U+" + cp.toString(16), ch, reason: "zero-width" });
  } catch (err) {
    broken.push({ cp: "U+" + cp.toString(16), ch, reason: err.message.slice(0, 60) });
  }
}

console.log(`WORKS (${works.length}):`);
for (const w of works) console.log(`  ${w.cp}  ${w.ch}`);
console.log(`\nBROKEN (${broken.length}):`);
for (const b of broken) console.log(`  ${b.cp}  ${b.ch}  -- ${b.reason}`);
