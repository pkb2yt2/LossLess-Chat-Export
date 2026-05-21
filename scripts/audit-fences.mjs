// Audit: for every test case, count the fence-pairs in the input LaTeX
// and verify the rendered output has the right number of stretched fences.
// If a `(...)` in TeX produces no SVG path or stretched-bracket lines, the
// parens are tiny.
//
// We can't perfectly count visual fences post-render, but we CAN check that
// each `\left(...\right)` or matched-paren expression triggers at least
// some paren-shaped draw primitives in the trace.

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
  // [label, tex, expected: { stretched_brackets, paren_paths, other_lines }]
  ["bracket-around-matrix", String.raw`A = \begin{bmatrix} a & b \\ c & d \end{bmatrix}`,
    { wantStretchedBrackets: true, wantStretchedParens: false }],
  ["vmatrix-bars", String.raw`\det A = \begin{vmatrix} a & b \\ c & d \end{vmatrix}`,
    { wantStretchedBrackets: false, wantStretchedParens: false }],
  ["pmatrix-parens", String.raw`A = \begin{pmatrix} a & b \\ c & d \end{pmatrix}`,
    { wantStretchedBrackets: false, wantStretchedParens: true }],
  ["paren-around-tall-frac", String.raw`\left(\frac{a}{b}\right)`,
    { wantStretchedParens: true }],
  ["brace-around-cases", String.raw`f(x) = \begin{cases} 1 & x>0 \\ 0 & x<0 \end{cases}`,
    { wantHalfBrace: true }],
  ["floor", String.raw`\lfloor \frac{n}{2} \rfloor`,
    { wantSynthBrackets: true }],
  ["ceil", String.raw`\lceil x \rceil`,
    { wantSynthBrackets: true }],
  ["abs-tall", String.raw`\left| \frac{x}{y} \right|`,
    { wantStretchedBar: true }],
  ["norm-tall", String.raw`\left\| \frac{x}{y} \right\|`,
    { wantStretchedDoubleBar: true }],
  ["angle", String.raw`\langle u + v, w \rangle`,
    { wantSynthAngles: true }],
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 14);

let warns = 0;
for (const [label, tex, expect] of cases) {
  const mathml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 14 });
  if (!layout) { console.log(`[${label}] LAYOUT NULL`); warns++; continue; }
  const page = doc.addPage([800, 800]);
  const lines = [];
  const paths = [];
  page.drawLine = (o) => { lines.push(o); };
  page.drawSvgPath = (d) => { paths.push(d); };
  page.drawText = () => {}; // we don't care about text for fence audit
  page.drawRectangle = () => {};

  try { layout.draw(page, 50, 400, fonts); }
  catch (e) { console.log(`[${label}] DRAW THREW: ${e.message}`); warns++; continue; }
  if (label === "angle") {
    console.log("  DEBUG angle lines:", lines.length);
    for (const l of lines.slice(0, 6)) {
      console.log("    ", JSON.stringify(l));
    }
  }

  // Classify primitives
  const vertical = lines.filter(l => Math.abs(l.start.x - l.end.x) < 1 && Math.abs(l.end.y - l.start.y) > 8);
  const horizontal = lines.filter(l => Math.abs(l.start.y - l.end.y) < 1 && Math.abs(l.end.x - l.start.x) > 4);
  const diagonal = lines.filter(l => Math.abs(l.start.x - l.end.x) > 2 && Math.abs(l.start.y - l.end.y) > 4);

  const checks = [];

  if (expect.wantStretchedBrackets) {
    const tall = vertical.filter(l => Math.abs(l.end.y - l.start.y) > 30);
    if (tall.length < 2) checks.push(`expected >=2 tall vertical lines, got ${tall.length}`);
  }
  if (expect.wantStretchedParens) {
    if (paths.length < 2) checks.push(`expected >=2 svg paths (parens), got ${paths.length}`);
  }
  if (expect.wantHalfBrace) {
    if (paths.length < 1) checks.push(`expected svg paths for half-brace, got ${paths.length}`);
  }
  if (expect.wantSynthBrackets) {
    if (vertical.length < 2) checks.push(`expected >=2 vertical (floor/ceil bars), got ${vertical.length}`);
    if (horizontal.length < 2) checks.push(`expected >=2 horizontal (floor/ceil ticks), got ${horizontal.length}`);
  }
  if (expect.wantStretchedBar) {
    const tall = vertical.filter(l => Math.abs(l.end.y - l.start.y) > 30);
    if (tall.length < 2) checks.push(`expected >=2 stretched bars, got ${tall.length}`);
  }
  if (expect.wantStretchedDoubleBar) {
    const tall = vertical.filter(l => Math.abs(l.end.y - l.start.y) > 30);
    if (tall.length < 4) checks.push(`expected >=4 stretched bars (2 doubles), got ${tall.length}`);
  }
  if (expect.wantSynthAngles) {
    if (diagonal.length < 4) checks.push(`expected >=4 diagonal lines (angle brackets), got ${diagonal.length}`);
  }

  if (checks.length) {
    console.log(`[${label}] FAIL:`);
    for (const c of checks) console.log(`  • ${c}`);
    console.log(`  v=${vertical.length} h=${horizontal.length} diag=${diagonal.length} paths=${paths.length}`);
    warns++;
  } else {
    console.log(`[${label}] OK`);
  }
}

console.log(`\n${warns} issues`);
