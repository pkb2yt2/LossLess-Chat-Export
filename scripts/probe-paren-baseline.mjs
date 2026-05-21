// Probe: how does pdf-lib position glyphs vertically? What's the relationship
// between drawText's `y` and the glyph's visual position?
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { writeFileSync } from "node:fs";

const doc = await PDFDocument.create();
const page = doc.addPage([400, 300]);
const font = await doc.embedFont(StandardFonts.TimesRoman);
const size = 24;

// Draw a horizontal reference line at y=150
page.drawLine({
  start: { x: 50, y: 150 },
  end: { x: 350, y: 150 },
  thickness: 0.5,
  color: rgb(1, 0, 0),
});

// Try drawing at the exact same y for comparison
page.drawText("Ay(", { x: 60, y: 150, font, size, color: rgb(0, 0, 0) });
page.drawText("Ay(", { x: 200, y: 150 - size * 0.3, font, size, color: rgb(0, 0, 0) });

// Label
page.drawText(`y=150 (red line)`, { x: 60, y: 200, font, size: 10, color: rgb(0.5, 0, 0) });
page.drawText(`drawText y=150`, { x: 60, y: 130, font, size: 8, color: rgb(0.5, 0.5, 0.5) });
page.drawText(`drawText y=150-0.3*size`, { x: 200, y: 130, font, size: 8, color: rgb(0.5, 0.5, 0.5) });

writeFileSync("D:/tmp/LossLess_temp/paren-baseline-probe.pdf", await doc.save());
console.log("Wrote D:/tmp/LossLess_temp/paren-baseline-probe.pdf");

// Also probe Times font metrics
const ascent = font.embedder.font.ascent;
const descent = font.embedder.font.descent;
const unitsPerEm = font.embedder.font.unitsPerEm;
console.log("Font metrics:");
console.log("  ascent:", ascent, "→ at size 24:", (ascent / unitsPerEm) * 24);
console.log("  descent:", descent, "→ at size 24:", (descent / unitsPerEm) * 24);
console.log("  unitsPerEm:", unitsPerEm);
