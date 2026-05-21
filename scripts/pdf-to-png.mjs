// Render a PDF's pages to PNG files for visual inspection.
//
// Usage: npx tsx scripts/pdf-to-png.mjs <pdf-path> [out-dir] [dpi]
// Defaults: out-dir = D:/tmp/LossLess_temp/pages, dpi = 144
//
// Uses Artifex's mupdf bindings which ship a full font subset including
// Symbol — so Greek and math glyphs render correctly (unlike pdfjs which
// substitutes Foxit fonts and shows empty boxes for unsupported glyphs).

import * as mupdf from "mupdf";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const pdfPath = process.argv[2] || "D:/tmp/LossLess_temp/GPT_final.pdf";
const outDir = process.argv[3] || "D:/tmp/LossLess_temp/pages";
const dpi = parseInt(process.argv[4] ?? "144", 10);

if (!existsSync(pdfPath)) {
  console.error("PDF not found:", pdfPath);
  process.exit(1);
}

await mkdir(outDir, { recursive: true });

console.log(`Rendering ${pdfPath} → ${outDir}/page-*.png @ ${dpi}dpi`);

const buf = await readFile(pdfPath);
const doc = mupdf.Document.openDocument(buf, "application/pdf");
const n = doc.countPages();
const matrix = mupdf.Matrix.scale(dpi / 72, dpi / 72);

for (let i = 0; i < n; i++) {
  const page = doc.loadPage(i);
  const pix = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
  const png = pix.asPNG();
  const out = path.join(outDir, `page-${String(i + 1).padStart(3, "0")}.png`);
  await writeFile(out, png);
  console.log(`  ${out}`);
}

console.log(`\nDone. ${n} pages written.`);
