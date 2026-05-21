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

const tests = [
  String.raw`g_i(x^\star) \le 0`,
  String.raw`\nabla_x \mathcal{L}(x^\star, \lambda^\star) = 0`,
  String.raw`f(x) + g(y) = h(z)`,
  String.raw`f(\theta x + (1-\theta) y) \le \theta f(x) + (1-\theta) f(y)`,
  String.raw`|x| = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}`,
  String.raw`\left( \frac{a}{b} \right)`,
  String.raw`\binom{n}{k} = \frac{n!}{k!(n-k)!}`,
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 14);
const titleFont = await doc.embedFont(StandardFonts.HelveticaBold);
const page = doc.addPage([800, 800]);
let y = 750;
for (const tex of tests) {
  const mml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const layout = layoutMathFromMathML(mml, { ...fonts, size: 14 });
  if (!layout) continue;
  page.drawText(tex.slice(0, 70), { x: 30, y, font: titleFont, size: 10, color: rgb(0.4, 0.4, 0.4) });
  y -= 14;
  // Reference baseline
  page.drawLine({
    start: { x: 30, y: y - layout.ascent },
    end: { x: 30 + layout.width + 20, y: y - layout.ascent },
    thickness: 0.2,
    color: rgb(0.8, 0.8, 0.8),
  });
  try {
    layout.draw(page, 40, y - layout.ascent, fonts);
  } catch (e) {
    page.drawText(`THREW: ${e.message}`, { x: 40, y: y - 14, font: titleFont, size: 10, color: rgb(0.8, 0, 0) });
  }
  y -= layout.ascent + layout.descent + 20;
}

writeFileSync("D:/tmp/LossLess_temp/paren-test.pdf", await doc.save());
console.log("Wrote D:/tmp/LossLess_temp/paren-test.pdf");
