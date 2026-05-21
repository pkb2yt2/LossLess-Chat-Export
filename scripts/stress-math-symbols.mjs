// Symbol-category stress test for the PDF math renderer.
//
// Renders one LaTeX expression per category to a real PDF, AND captures every
// "[Lossless] unmapped math char:" warning. Anything unmapped is a TODO for
// MATH_FALLBACKS.
//
// Run: node scripts/stress-math-symbols.mjs
// Output:
//   D:/tmp/LossLess_temp/stress-math.pdf      — visual inspection
//   stdout                                    — list of unmapped chars
//
// Failures must be ZERO. If the script logs any "unmapped math char" lines,
// add them to MATH_FALLBACKS in src/renderers/pdf/math-render.ts.

import { JSDOM } from "jsdom";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import temml from "temml";
import { writeFileSync } from "node:fs";

const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

const unmapped = new Set();
const origWarn = console.warn.bind(console);
console.warn = (...args) => {
  if (typeof args[0] === "string" && args[0].includes("unmapped math char")) {
    // shape: "[Lossless] unmapped math char:", ch, "U+xxxx"
    unmapped.add(`${args[1]}\t${args[2]}`);
    return;
  }
  origWarn(...args);
};

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

// Each entry: [category label, LaTeX expression]
const CATEGORIES = [
  // 1. Basic operators
  ["arithmetic",            String.raw`a + b - c \cdot d \div e \times f = g`],
  ["comparison",            String.raw`a < b \le c \ne d \ge e > f \approx g \equiv h \cong i`],
  ["assignment",            String.raw`x := y \mathrel{\coloneqq} z \mathrel{=:} w \doteq v`],

  // 2. Set theory
  ["set-membership",        String.raw`x \in S, y \notin T, z \ni S, A \subset B, C \subseteq D, E \supset F, G \supseteq H`],
  ["set-operators",         String.raw`A \cup B \cap C \setminus D \triangle E \uplus F \sqcup G \sqcap H`],
  ["set-special",           String.raw`\emptyset, \mathbb{N}, \mathbb{Z}, \mathbb{Q}, \mathbb{R}, \mathbb{C}, \mathbb{P}, \aleph_0, \aleph_1`],

  // 3. Logic
  ["logic-quantifiers",     String.raw`\forall x \exists y : P(x,y)`],
  ["logic-connectives",     String.raw`p \land q \lor \neg r \to s \leftrightarrow t \Rightarrow u \Leftrightarrow v`],
  ["logic-relations",       String.raw`\Gamma \vdash \phi, \Gamma \models \phi, \top, \bot, \nvdash, \nvDash`],

  // 4. Greek
  ["greek-lower",           String.raw`\alpha \beta \gamma \delta \epsilon \zeta \eta \theta \iota \kappa \lambda \mu \nu \xi \pi \rho \sigma \tau \upsilon \phi \chi \psi \omega`],
  ["greek-upper",           String.raw`\Gamma \Delta \Theta \Lambda \Xi \Pi \Sigma \Upsilon \Phi \Psi \Omega`],
  ["greek-variants",        String.raw`\varepsilon \vartheta \varpi \varphi \varrho \varsigma`],

  // 5. Big operators
  ["sums-products",         String.raw`\sum_{i=1}^n x_i \cdot \prod_{j=1}^m y_j`],
  ["integrals",             String.raw`\int_a^b f(x)\,dx, \iint_D g, \iiint_V h, \oint_C \mathbf{F} \cdot d\mathbf{r}`],
  ["coproduct",             String.raw`\coprod_{i \in I} X_i, \bigcap_n A_n, \bigcup_n B_n, \bigsqcup_n C_n`],
  ["big-circles",           String.raw`\bigoplus_{i} V_i, \bigotimes_{j} W_j, \bigodot_{k} U_k`],

  // 6. Arrows
  ["arrows-single",         String.raw`a \to b, c \leftarrow d, e \leftrightarrow f, g \mapsto h, i \hookrightarrow j, k \hookleftarrow l`],
  ["arrows-double",         String.raw`a \Rightarrow b, c \Leftarrow d, e \Leftrightarrow f, g \implies h, i \iff j`],
  ["arrows-vertical",       String.raw`p \uparrow q, r \downarrow s, t \updownarrow u, v \Uparrow w, x \Downarrow y`],
  ["arrows-misc",           String.raw`\rightharpoonup, \leftharpoonup, \rightleftharpoons, \rightsquigarrow, \longmapsto`],

  // 7. Fractions, roots, scripts
  ["fractions",             String.raw`\frac{a}{b} + \dfrac{c}{d} - \tfrac{e}{f}, \frac{1}{1+\frac{1}{1+x}}`],
  ["roots",                 String.raw`\sqrt{x}, \sqrt[3]{y}, \sqrt[n]{x^2+y^2}`],
  ["sub-sup",               String.raw`x_1^2, y_{i,j}^{k+1}, z^{a_b^c}, \int_a^b, \sum_{i=1}^n`],

  // 8. Fences (the bug case from screenshot 2)
  ["floor-ceil",            String.raw`Q = \lfloor N/2 \rfloor + 1, \lceil x \rceil, \lfloor \frac{N}{2} \rfloor`],
  ["angle-norm",            String.raw`\langle u, v \rangle, \|x\|_2, |x|, \|A\|_F`],
  ["matrices-bracketed",    String.raw`\begin{bmatrix} a & b \\ c & d \end{bmatrix}, \begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}, \begin{vmatrix} a & b \\ c & d \end{vmatrix}`],

  // 9. Misc math symbols
  ["calculus",              String.raw`\partial_x f, \nabla \cdot \mathbf{F}, \nabla \times \mathbf{B}, \Delta x, dx, \delta x`],
  ["geometry",              String.raw`\angle ABC, \perp, \parallel, \triangle ABC, \square, \diamond`],
  ["proportional",          String.raw`y \propto x, a \sim b, c \simeq d, e \asymp f, x \approx y`],

  // 10. Special letter-like
  ["letter-like",           String.raw`\hbar, \ell, \wp, \Re(z), \Im(z), \aleph, \mathbb{1}`],
  ["math-bb-cal-frak",      String.raw`\mathbb{ABC}, \mathcal{XYZ}, \mathfrak{ghi}, \mathscr{LMN}`],

  // 11. Heavy real-world equations
  ["cls-formula",           String.raw`CLS = \sum_i (\text{impact}_i \times \text{distance}_i)`],
  ["sigmoid",               String.raw`h_\theta(x) = \frac{1}{1 + e^{-\theta^\top x}}`],
  ["schrodinger",           String.raw`i\hbar \frac{\partial}{\partial t}\Psi(\mathbf{r}, t) = \left[ -\frac{\hbar^2}{2m}\nabla^2 + V(\mathbf{r}, t)\right]\Psi(\mathbf{r}, t)`],
  ["cases",                 String.raw`f(x)= \begin{cases} x^2, & x < 0 \\ \sin(\theta x), & 0 \le x < \pi \\ e^{-\sigma x}, & x \ge \pi \end{cases}`],
  ["aligned",               String.raw`\begin{aligned}(a+b)^2 &= (a+b)(a+b) \\ &= a^2 + 2ab + b^2\end{aligned}`],

  // 12. CRDT / order theory (from test_4.pdf bug report)
  ["crdt-merge",            String.raw`a \oplus b = b \oplus a, (a \oplus b) \oplus c = a \oplus (b \oplus c), a \oplus a = a`],
  ["order-relations",       String.raw`a \preceq b, c \succeq d, e \sqsubseteq f, g \sqsupseteq h, x \prec y, z \succ w`],
  ["lattice-meet-join",     String.raw`a \sqcap b, c \sqcup d, e \wedge f, g \vee h`],

  // 13. Misc / footguns
  ["empty-frac",            String.raw`\frac{}{x}, \frac{x}{}`],
  ["nested-deep",           String.raw`a^{b^{c^{d^{e}}}}`],
  ["mixed-text",            String.raw`x = 5 \text{ apples} + 3 \text{ oranges}`],
  ["overunder",             String.raw`\overline{x}, \underline{y}, \widehat{z}, \widetilde{w}, \overbrace{1+2+3}^{6}`],
  ["primes",                String.raw`f'(x), g''(y), h'''(z), f^{(n)}(x)`],

  // 14. Regression: every "?" pattern that appeared in test_4.pdf
  ["test4-floor",           String.raw`Q = \lfloor N/2 \rfloor + 1`],
  ["test4-ceiling",         String.raw`\text{majority}(N) = \lceil N/2 \rceil + 1`],
  ["test4-iff",             String.raw`ab \iff L(a) < L(b)`],
  ["test4-centernot",       String.raw`L(a) < L(b) \centernot\iff ab`],
  ["test4-symdiff",         String.raw`A \triangle B \iff \neg(A \cap B) \cup \neg(B \cap A)`],
  ["test4-oplus-crdt",      String.raw`a \oplus b = b \oplus a`],
  ["test4-min-set",         String.raw`\{ \text{node}(k) = \min_{n_i : h(n_i) \geq h(k)} \}`],
  ["test4-log-star",        String.raw`T_{gossip} = O(\log^* N)`],
  ["test4-max-subscript",   String.raw`\max_{x \in X}(f(x))`],
  ["test4-Q-in-Q",          String.raw`Q \in \mathbb{Q}`],

  // 15. Regression: math with leftover delimiters (from ChatGPT table cells).
  // These SHOULD render correctly because the renderer strips outer
  // \(...\), \[...\], $...$, and $$...$$ before passing to Temml.
  ["delim-parens",          String.raw`\(\bar{x}=\frac{1}{n}\sum_{i=1}^n x_i\)`],
  ["delim-brackets",        String.raw`\[\sum_{i=1}^{n}i=\frac{n(n+1)}{2}\]`],
  ["delim-dollar",          String.raw`$x^2 + y^2 = z^2$`],
  ["delim-dollar-dollar",   String.raw`$$\int_a^b f(x)\,dx$$`],

  // 16. Real-world equations from the user's failed exports.
  ["hessian-matrix",        String.raw`\nabla^2 f(x) = \begin{bmatrix} \frac{\partial^2 f}{\partial x_1^2} & \frac{\partial^2 f}{\partial x_1 \partial x_2} & \cdots & \frac{\partial^2 f}{\partial x_1 \partial x_n} \\ \frac{\partial^2 f}{\partial x_2 \partial x_1} & \frac{\partial^2 f}{\partial x_2^2} & \cdots & \frac{\partial^2 f}{\partial x_2 \partial x_n} \\ \vdots & \vdots & \ddots & \vdots \\ \frac{\partial^2 f}{\partial x_n \partial x_1} & \frac{\partial^2 f}{\partial x_n \partial x_2} & \cdots & \frac{\partial^2 f}{\partial x_n^2} \end{bmatrix}`],
  ["double-integral",       String.raw`\iint_D f(x,y)\, dA`],
  ["triple-integral",       String.raw`\iiint_V f(x,y,z)\, dV`],
  ["contour-integral",      String.raw`\oint_C \mathbf{F} \cdot d\mathbf{r}`],
  ["surface-integral",      String.raw`\iint_S \mathbf{F} \cdot \mathbf{n}\, dS`],
  ["kkt-grad-L",            String.raw`\nabla_x \mathcal{L}(x^\star, \lambda^\star, \nu^\star) = 0`],
  ["kkt-lambda-g",          String.raw`\lambda_i^\star g_i(x^\star) = 0`],
  ["triangle-ineq-norm",    String.raw`\|x + y\| \le \|x\| + \|y\|`],
  ["jensen",                String.raw`f(\mathbb{E}[X]) \le \mathbb{E}[f(X)]`],
  ["cauchy-schwarz",        String.raw`|\langle x, y \rangle| \le \|x\|_2 \|y\|_2`],
  ["am-gm",                 String.raw`\frac{x_1 + x_2 + \cdots + x_n}{n} \ge \sqrt[n]{x_1 x_2 \cdots x_n}`],
  ["convex-def",            String.raw`f(\theta x + (1-\theta) y) \le \theta f(x) + (1-\theta) f(y)`],
  ["cases-piecewise",       String.raw`|x| = \begin{cases} x & \text{if } x \ge 0 \\ -x & \text{if } x < 0 \end{cases}`],
  ["cases-three",           String.raw`\operatorname{sgn}(x) = \begin{cases} 1 & x > 0 \\ 0 & x = 0 \\ -1 & x < 0 \end{cases}`],
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 12);
const titleFont = await doc.embedFont(StandardFonts.HelveticaBold);
const bodyFont = await doc.embedFont(StandardFonts.Helvetica);

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 50;

let page = doc.addPage([PAGE_W, PAGE_H]);
let y = PAGE_H - MARGIN;

function ensureSpace(needed) {
  if (y - needed < MARGIN) {
    page = doc.addPage([PAGE_W, PAGE_H]);
    y = PAGE_H - MARGIN;
  }
}

const report = [];

// Same strip logic as in src/renderers/pdf/index.ts:stripMathDelimiters
function stripDelims(t) {
  let s = t.trim();
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith("\\(") && s.endsWith("\\)")) { s = s.slice(2, -2).trim(); changed = true; }
    else if (s.startsWith("\\[") && s.endsWith("\\]")) { s = s.slice(2, -2).trim(); changed = true; }
    else if (s.startsWith("$$") && s.endsWith("$$") && s.length >= 4) { s = s.slice(2, -2).trim(); changed = true; }
    else if (s.startsWith("$") && s.endsWith("$") && s.length >= 2) { s = s.slice(1, -1).trim(); changed = true; }
  }
  return s;
}

for (const [label, rawTex] of CATEGORIES) {
  const tex = stripDelims(rawTex);
  let mathml;
  try {
    mathml = temml.renderToString(tex, {
      displayMode: true,
      strict: false,
      throwOnError: false,
      annotate: false,
    });
  } catch (err) {
    report.push({ label, tex, ok: false, error: `temml: ${err.message}` });
    continue;
  }
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 12 });
  if (!layout) {
    report.push({ label, tex, ok: false, error: "layoutMathFromMathML returned null" });
    continue;
  }

  // Draw label + LaTeX source + rendered math, stacked.
  const totalH = 14 + 12 + layout.ascent + layout.descent + 10;
  ensureSpace(totalH);

  // Label
  page.drawText(label, {
    x: MARGIN, y: y - 12,
    font: titleFont, size: 11,
    color: rgb(0.1, 0.3, 0.6),
  });
  y -= 14;

  // LaTeX source (truncated)
  const src = tex.length > 80 ? tex.slice(0, 77) + "..." : tex;
  page.drawText(src, {
    x: MARGIN, y: y - 10,
    font: bodyFont, size: 8,
    color: rgb(0.4, 0.4, 0.4),
  });
  y -= 12;

  // Rendered math
  const mathY = y - layout.ascent;
  try {
    layout.draw(page, MARGIN + 20, mathY, fonts);
    report.push({ label, tex, ok: true, width: layout.width, ascent: layout.ascent });
  } catch (err) {
    report.push({ label, tex, ok: false, error: `draw: ${err.message}` });
    page.drawText(`[DRAW FAIL: ${err.message}]`, {
      x: MARGIN + 20, y: mathY,
      font: bodyFont, size: 10,
      color: rgb(0.8, 0.1, 0.1),
    });
  }
  y -= layout.ascent + layout.descent + 8;

  // Separator
  page.drawLine({
    start: { x: MARGIN, y },
    end: { x: PAGE_W - MARGIN, y },
    thickness: 0.3,
    color: rgb(0.9, 0.9, 0.9),
  });
  y -= 6;
}

const bytes = await doc.save();
const outPath = "D:/tmp/LossLess_temp/stress-math.pdf";
writeFileSync(outPath, bytes);

console.log("\n========== STRESS-TEST SUMMARY ==========");
console.log(`Total categories: ${report.length}`);
console.log(`Passed:           ${report.filter(r => r.ok).length}`);
console.log(`Failed:           ${report.filter(r => !r.ok).length}`);

const failures = report.filter(r => !r.ok);
if (failures.length) {
  console.log("\nFailures:");
  for (const f of failures) {
    console.log(`  ${f.label}: ${f.error}`);
    console.log(`    LaTeX: ${f.tex}`);
  }
}

console.log(`\nUnmapped chars (${unmapped.size}):`);
for (const u of unmapped) console.log(`  ${u}`);

console.log(`\nPDF: ${outPath}`);

if (failures.length || unmapped.size) {
  process.exit(1);
}
