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

const tex = String.raw`|x| = \begin{cases} x, & x \ge 0 \\ -x, & x < 0 \end{cases}`;
const mathml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 14);
const layout = layoutMathFromMathML(mathml, { ...fonts, size: 14 });
if (!layout) { console.log("NULL"); process.exit(1); }

console.log("Layout bbox:", { width: layout.width, ascent: layout.ascent, descent: layout.descent, totalH: layout.ascent + layout.descent });

const page = doc.addPage([800, 600]);
const paths = [];
const lines = [];
const origPath = page.drawSvgPath.bind(page);
const origLine = page.drawLine.bind(page);
page.drawSvgPath = (d, opts) => { paths.push(d.slice(0, 80)); return origPath(d, opts); };
page.drawLine = (opts) => { lines.push(opts); return origLine(opts); };

layout.draw(page, 50, 400, fonts);

console.log("paths:", paths.length);
for (const p of paths) console.log("  ", p);
console.log("vertical lines:", lines.filter(l => Math.abs(l.start.x - l.end.x) < 1 && Math.abs(l.end.y - l.start.y) > 8).length);
console.log("horizontal lines:", lines.filter(l => Math.abs(l.start.y - l.end.y) < 1 && Math.abs(l.end.x - l.start.x) > 4).length);
