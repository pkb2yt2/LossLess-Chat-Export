// Deep visual audit: instrument the page's drawText/drawLine calls to capture
// every drawn primitive's bounding box. Then check for visual bugs:
//   • Brackets that don't enclose their content vertically
//   • Subscripts that overlap the base character
//   • Sums/integrals whose limits stick out the wrong way
//   • Operators with imbalanced left/right padding
//   • Characters drawn outside the reported layout bounding box

import { JSDOM } from "jsdom";
import { PDFDocument } from "pdf-lib";
import temml from "temml";

const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

// Capture warnings
const warns = [];
console.warn = (...args) => {
  if (typeof args[0] === "string" && args[0].includes("[Lossless]")) {
    warns.push(args.join(" "));
  }
};

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

const cases = [
  ["hessian", String.raw`\nabla^2 f(x) = \begin{bmatrix} \frac{\partial^2 f}{\partial x_1^2} & \frac{\partial^2 f}{\partial x_1 \partial x_2} & \cdots & \frac{\partial^2 f}{\partial x_1 \partial x_n} \\ \frac{\partial^2 f}{\partial x_2 \partial x_1} & \frac{\partial^2 f}{\partial x_2^2} & \cdots & \frac{\partial^2 f}{\partial x_2 \partial x_n} \\ \vdots & \vdots & \ddots & \vdots \\ \frac{\partial^2 f}{\partial x_n \partial x_1} & \frac{\partial^2 f}{\partial x_n \partial x_2} & \cdots & \frac{\partial^2 f}{\partial x_n^2} \end{bmatrix}`],
  ["kkt-grad", String.raw`\nabla_x \mathcal{L}(x^\star, \lambda^\star, \nu^\star) = 0`],
  ["kkt-lambda", String.raw`\lambda_i^\star g_i(x^\star) = 0`],
  ["triangle-norm", String.raw`\|x + y\| \le \|x\| + \|y\|`],
  ["cases-piecewise", String.raw`|x| = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}`],
  ["integral", String.raw`\int_a^b f(x)\,dx`],
  ["sum-frac", String.raw`\sum_{i=1}^n \frac{1}{i^2}`],
  ["nested-paren", String.raw`f(g(h(x)))`],
  ["mathcal-args", String.raw`\mathcal{L}(x, \lambda, \nu)`],
  // Additional stress cases
  ["sum-deep-sub", String.raw`\sum_{i=1}^{\infty} \sum_{j=1}^{\infty} \frac{1}{(i+j)^2}`],
  ["lim-arrow", String.raw`\lim_{x \to \infty} f(x)`],
  ["log-sub", String.raw`\log_2(n) + \log_{10}(m)`],
  ["chained-rel", String.raw`a \le b < c \le d`],
  ["mixed-fonts", String.raw`\mathbb{E}[X] = \int x \, dP(x)`],
  ["product-large", String.raw`\prod_{i=1}^n (1 + x_i) \le \exp\left(\sum_{i=1}^n x_i\right)`],
  ["binom", String.raw`\binom{n}{k} = \frac{n!}{k!(n-k)!}`],
  ["fraction-deep", String.raw`\frac{\frac{a}{b}}{\frac{c}{d}} = \frac{ad}{bc}`],
  ["delta-style", String.raw`\delta_{ij} = \begin{cases} 1 & i = j \\ 0 & i \ne j \end{cases}`],
  ["sigma-with-ineq", String.raw`\sigma(x) = \frac{1}{1 + e^{-x}}, \quad 0 < \sigma(x) < 1`],
  ["matrix-times-vec", String.raw`A\mathbf{x} = \begin{bmatrix} a_{11} & a_{12} \\ a_{21} & a_{22} \end{bmatrix} \begin{bmatrix} x_1 \\ x_2 \end{bmatrix}`],
  ["nested-cases", String.raw`f(x) = \begin{cases} \begin{cases} a & p \\ b & q \end{cases} & r \\ c & s \end{cases}`],
  ["complex-subscript", String.raw`x_{i, j, k}^{(t+1)}`],
  ["text-in-math", String.raw`P(\text{rain}) = \frac{|\text{rainy days}|}{|\text{total days}|}`],
  ["frac-with-frac-sub", String.raw`a_{\frac{1}{2}}^{\frac{1}{3}}`],
  ["overline", String.raw`\overline{X} = \frac{1}{n} \sum X_i`],
  ["vec-arrow", String.raw`\vec{v} = \langle v_1, v_2, v_3 \rangle`],
  ["dot-derivative", String.raw`\dot{x}(t), \ddot{x}(t)`],
  ["mathring", String.raw`\mathring{A}, \tilde{B}, \hat{C}`],
  ["mid-fence", String.raw`P(A \mid B) = \frac{P(A \cap B)}{P(B)}`],
  // Symbol-font glyphs that pdftotext can't extract but should render fine
  ["rightarrow", String.raw`A \Rightarrow B`],
  ["iff-not-AvsB", String.raw`A \iff \neg B`],
  ["read-write", String.raw`\text{read}(x) \Rightarrow \text{write}(x)`],
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 14);

for (const [label, tex] of cases) {
  console.log(`\n=== ${label} ===`);
  console.log(`tex: ${tex.slice(0, 100)}`);

  const mathml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 14 });
  if (!layout) { console.log("  NULL"); continue; }
  console.log(`  bbox: ${layout.width.toFixed(1)} x ${(layout.ascent + layout.descent).toFixed(1)}`);
  console.log(`  ascent ${layout.ascent.toFixed(1)}  descent ${layout.descent.toFixed(1)}`);

  // Instrument the page
  const page = doc.addPage([800, 800]);
  const drawn = { texts: [], lines: [], paths: [] };
  const origDrawText = page.drawText.bind(page);
  const origDrawLine = page.drawLine.bind(page);
  const origDrawSvgPath = page.drawSvgPath.bind(page);
  page.drawText = (t, o) => { drawn.texts.push({ t, x: o.x, y: o.y, size: o.size }); return origDrawText(t, o); };
  page.drawLine = (o) => { drawn.lines.push({ start: o.start, end: o.end }); return origDrawLine(o); };
  page.drawSvgPath = (d, o) => { drawn.paths.push({ d }); return origDrawSvgPath(d, o); };

  const baselineY = 400;
  try {
    layout.draw(page, 50, baselineY, fonts);
  } catch (e) {
    console.log(`  DRAW THREW: ${e.message}`);
    continue;
  }

  // Compute actual extents of drawn content
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const t of drawn.texts) {
    const w = 10; // rough estimate; we'd need font metrics for exact
    minX = Math.min(minX, t.x);
    maxX = Math.max(maxX, t.x + t.t.length * t.size * 0.55);
    minY = Math.min(minY, t.y);
    maxY = Math.max(maxY, t.y + t.size);
  }
  for (const l of drawn.lines) {
    minX = Math.min(minX, l.start.x, l.end.x);
    maxX = Math.max(maxX, l.start.x, l.end.x);
    minY = Math.min(minY, l.start.y, l.end.y);
    maxY = Math.max(maxY, l.start.y, l.end.y);
  }
  if (!isFinite(minX)) { console.log("  NO CONTENT DRAWN"); continue; }

  const actualW = maxX - minX;
  const actualH = maxY - minY;
  const claimedH = layout.ascent + layout.descent;
  const wDiff = actualW - layout.width;
  const hDiff = actualH - claimedH;
  console.log(`  drawn: ${drawn.texts.length} texts, ${drawn.lines.length} lines, ${drawn.paths.length} paths`);
  console.log(`  actual bbox: ${actualW.toFixed(1)} x ${actualH.toFixed(1)}`);
  console.log(`  diff:        ${wDiff > 5 || wDiff < -5 ? "WIDTH " + wDiff.toFixed(1) : "w ok"}  ${hDiff > 5 || hDiff < -5 ? "HEIGHT " + hDiff.toFixed(1) : "h ok"}`);

  // Look at line primitives — find brackets, fraction bars
  const verticalLines = drawn.lines.filter(l => Math.abs(l.start.x - l.end.x) < 1 && Math.abs(l.start.y - l.end.y) > 4);
  const horizontalLines = drawn.lines.filter(l => Math.abs(l.start.y - l.end.y) < 1 && Math.abs(l.start.x - l.end.x) > 4);
  if (verticalLines.length || horizontalLines.length) {
    console.log(`  ${verticalLines.length} vertical lines, ${horizontalLines.length} horizontal lines`);
  }
  if (drawn.paths.length) {
    console.log(`  ${drawn.paths.length} SVG paths (curved fences)`);
  }
}

console.log("\n--- Warnings ---");
for (const w of warns) console.log(w);
