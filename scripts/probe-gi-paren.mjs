import { JSDOM } from "jsdom";
import { PDFDocument } from "pdf-lib";
import temml from "temml";

const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
globalThis.document = j.window.document;
globalThis.window = j.window;

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

const cases = [
  ["g_i(x*)", String.raw`g_i(x^\star) \le 0`],
  ["nabla_x L(x*,l*)", String.raw`\nabla_x \mathcal{L}(x^\star, \lambda^\star) = 0`],
  ["f(theta x + (1-theta) y)", String.raw`f(\theta x + (1-\theta) y) \le \theta f(x)`],
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 11);

for (const [label, tex] of cases) {
  console.log(`\n=== ${label}`);
  const mml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const layout = layoutMathFromMathML(mml, { ...fonts, size: 14 });
  if (!layout) { console.log("NULL"); continue; }

  const page = doc.addPage([800, 400]);
  const texts = [];
  const paths = [];
  page.drawText = (t, o) => { texts.push({ t, x: o.x.toFixed(1), size: o.size }); };
  page.drawSvgPath = (d) => { paths.push(d.slice(0, 50)); };
  page.drawLine = () => {};

  layout.draw(page, 50, 200, fonts);

  // Count parens
  const openCount = texts.filter(t => t.t === "(").length;
  const closeCount = texts.filter(t => t.t === ")").length;
  console.log(`  texts: ${texts.length}, paths: ${paths.length}`);
  console.log(`  ( count: ${openCount}, ) count: ${closeCount}`);
  for (const t of texts.filter(t => t.t === "(" || t.t === ")")) {
    console.log(`    "${t.t}" at x=${t.x}, size=${t.size}`);
  }
}
