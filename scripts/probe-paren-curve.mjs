// Render a few stretched parens via drawSvgPath to validate the path geometry.
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { writeFileSync } from "node:fs";

const doc = await PDFDocument.create();
const page = doc.addPage([400, 400]);

// Draw a reference baseline
page.drawLine({
  start: { x: 30, y: 200 }, end: { x: 370, y: 200 },
  thickness: 0.3, color: rgb(0.8, 0.8, 0.8),
});

// Test: paren from y=240 down to y=160 (40pt tall)
// Bulging LEFT (open paren)
const yTop = 240, yBot = 160;
const x = 60, w = 8;
const tipX = x + w - 1;  // right side (touches content)
const bulgeX = x + 1;     // left side (bulge)
const handleLen = (yTop - yBot) * 0.3;
const d = `M ${tipX} ${yTop} C ${bulgeX} ${yTop - handleLen}, ${bulgeX} ${yBot + handleLen}, ${tipX} ${yBot}`;
console.log("Path:", d);

page.drawSvgPath(d, {
  borderColor: rgb(0, 0, 0),
  borderWidth: 0.6,
});

// Closing paren mirrored
const x2 = 200, w2 = 8;
const tipX2 = x2 + 1;
const bulgeX2 = x2 + w2 - 1;
const d2 = `M ${tipX2} ${yTop} C ${bulgeX2} ${yTop - handleLen}, ${bulgeX2} ${yBot + handleLen}, ${tipX2} ${yBot}`;
page.drawSvgPath(d2, {
  borderColor: rgb(0, 0, 0),
  borderWidth: 0.6,
});

// Label
const font = await doc.embedFont(StandardFonts.Helvetica);
page.drawText("Open paren", { x: 50, y: 130, font, size: 10 });
page.drawText("Close paren", { x: 190, y: 130, font, size: 10 });
page.drawText("(baseline line at y=200, parens from y=160 to y=240)",
  { x: 30, y: 100, font, size: 8, color: rgb(0.5, 0.5, 0.5) });

writeFileSync("D:/tmp/LossLess_temp/paren-curve-probe.pdf", await doc.save());
console.log("Wrote D:/tmp/LossLess_temp/paren-curve-probe.pdf");
