// Render a few of the bug cases AS PDF, then inspect the drawn primitives
// to count how many parens actually got drawn.
import { JSDOM } from "jsdom";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import temml from "temml";
import { writeFileSync } from "node:fs";

const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
globalThis.document = j.window.document;
globalThis.window = j.window;

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

const cases = [
  ["log-1-plus-x2", String.raw`\log(1 + x^2)`],
  ["sin-x", String.raw`\sin(x)`],
  ["full-expr", String.raw`f(x) = \sqrt{x^2+1} + \log(1+x^2) + e^{-x}`],
  ["P-B-given-A", String.raw`P(B|A) P(A)`],
  ["p-x-given-theta", String.raw`p(x_i|\theta)`],
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 14);
const titleFont = await doc.embedFont(StandardFonts.HelveticaBold);

const PAGE_W = 595, PAGE_H = 842;

for (const [label, tex] of cases) {
  console.log(`\n=== ${label} ===`);
  const mathml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 14 });
  if (!layout) { console.log("LAYOUT NULL"); continue; }

  const page = doc.addPage([PAGE_W, PAGE_H]);
  // Instrument
  const texts = [];
  const paths = [];
  const lines = [];
  const origDrawText = page.drawText.bind(page);
  const origDrawSvgPath = page.drawSvgPath.bind(page);
  const origDrawLine = page.drawLine.bind(page);
  page.drawText = (t, o) => { texts.push({ t, x: o.x }); return origDrawText(t, o); };
  page.drawSvgPath = (d, o) => { paths.push({ d: d.slice(0, 50) }); return origDrawSvgPath(d, o); };
  page.drawLine = (o) => { lines.push({ start: o.start, end: o.end }); return origDrawLine(o); };

  page.drawText(label, { x: 30, y: 800, font: titleFont, size: 11, color: rgb(0, 0, 0) });
  layout.draw(page, 50, 750, fonts);

  console.log(`texts: ${texts.length}`);
  // Show every text drawn
  for (const t of texts.slice(2)) { // skip label
    console.log(`  text:`, JSON.stringify(t.t), `x=${t.x.toFixed(1)}`);
  }
  console.log(`paths: ${paths.length}`);
  for (const p of paths) console.log(`  path: ${p.d}`);
  console.log(`lines: ${lines.length}`);
}

writeFileSync("D:/tmp/LossLess_temp/paren-probe.pdf", await doc.save());
console.log("\nWrote D:/tmp/LossLess_temp/paren-probe.pdf");
