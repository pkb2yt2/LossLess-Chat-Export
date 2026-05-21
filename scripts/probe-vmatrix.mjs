import { JSDOM } from "jsdom";
import { PDFDocument } from "pdf-lib";
import temml from "temml";
const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
globalThis.document = j.window.document;
globalThis.window = j.window;

const { embedMathFonts, layoutMathFromMathML } = await import("../src/renderers/pdf/math-render.ts");

for (const tex of [
  String.raw`\begin{vmatrix} a & b \\ c & d \end{vmatrix}`,
  String.raw`\begin{vmatrix} a & b & c \\ d & e & f \\ g & h & i \end{vmatrix}`,
]) {
  const mml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const doc = await PDFDocument.create();
  const fonts = await embedMathFonts(doc, 14);
  const layout = layoutMathFromMathML(mml, { ...fonts, size: 14 });
  if (!layout) continue;
  const page = doc.addPage([400, 400]);
  const lines = [];
  page.drawLine = (o) => lines.push(o);
  layout.draw(page, 50, 200, fonts);
  const verticals = lines.filter(l => Math.abs(l.start.x - l.end.x) < 1);
  console.log(`=== ${tex.slice(0, 60)}`);
  console.log(`  layout: w=${layout.width.toFixed(1)} asc=${layout.ascent.toFixed(1)} desc=${layout.descent.toFixed(1)} total=${(layout.ascent+layout.descent).toFixed(1)}`);
  for (const l of verticals) console.log(`  bar: x=${l.start.x.toFixed(1)} y=[${l.start.y.toFixed(1)}..${l.end.y.toFixed(1)}] height=${Math.abs(l.end.y - l.start.y).toFixed(1)}`);
}
