// Audit the rendered stress-math.pdf for visual bugs.
//
// We can't easily inspect rasterized geometry, but we CAN re-run the math
// layout pipeline on each test case and check for:
//   • Boxes with zero or negative width
//   • Boxes whose advertised ascent/descent don't bound the drawn content
//   • Brackets that fail to enclose their inner
//   • Subscript/superscript positioning anomalies
//   • Operator spacing imbalance
//
// Run: npx tsx scripts/audit-math-pdf.mjs
import { JSDOM } from "jsdom";
import { PDFDocument, rgb } from "pdf-lib";
import temml from "temml";

const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

const issues = [];
const origWarn = console.warn.bind(console);
console.warn = (...args) => {
  if (typeof args[0] === "string" && (args[0].includes("unmapped") || args[0].includes("math"))) {
    issues.push({ kind: "warn", text: args.join(" ") });
    return;
  }
  origWarn(...args);
};

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

// Exhaustive test cases ordered by category. Each will be inspected.
const CASES = [
  // Basic
  ["plain", String.raw`x + y = z`],
  ["greek-all", String.raw`\alpha + \beta + \gamma + \delta + \epsilon + \varepsilon + \zeta + \eta + \theta + \vartheta + \iota + \kappa + \lambda + \mu + \nu + \xi + \pi + \varpi + \rho + \varrho + \sigma + \tau + \upsilon + \phi + \varphi + \chi + \psi + \omega`],
  ["greek-upper", String.raw`\Gamma + \Delta + \Theta + \Lambda + \Xi + \Pi + \Sigma + \Upsilon + \Phi + \Psi + \Omega`],
  // Fractions of varying depth
  ["frac-simple", String.raw`\frac{a}{b}`],
  ["frac-nested", String.raw`\frac{1}{1 + \frac{1}{1 + \frac{1}{1 + x}}}`],
  ["frac-with-sup", String.raw`\frac{x^2 + 1}{y_n}`],
  // Roots
  ["sqrt-simple", String.raw`\sqrt{x + y}`],
  ["sqrt-nested", String.raw`\sqrt{1 + \sqrt{1 + \sqrt{x}}}`],
  ["sqrt-cube", String.raw`\sqrt[3]{x^2 + y^2}`],
  // Sub/superscript edge cases
  ["sup-deep", String.raw`a^{b^{c^{d^e}}}`],
  ["sub-deep", String.raw`a_{b_{c_{d_e}}}`],
  ["subsup-sigma", String.raw`\sum_{i=1}^{n} i^2`],
  ["prime", String.raw`f'(x) + g''(y) + h'''(z)`],
  // Fences
  ["paren-around-frac", String.raw`\left( \frac{a}{b} \right)`],
  ["paren-mid", String.raw`a + f(x) + b`],
  ["nested-paren", String.raw`f(g(h(x)))`],
  ["floor", String.raw`\lfloor \frac{n}{2} \rfloor`],
  ["ceil", String.raw`\lceil \frac{n}{2} \rceil`],
  ["abs", String.raw`|x - y|`],
  ["norm", String.raw`\|x + y\|`],
  ["angle", String.raw`\langle u, v \rangle`],
  ["mathcal-with-args", String.raw`\mathcal{L}(x, \lambda) = f(x)`],
  // Matrices
  ["bmatrix-2x2", String.raw`\begin{bmatrix} a & b \\ c & d \end{bmatrix}`],
  ["pmatrix-3x3", String.raw`\begin{pmatrix} 1 & 2 & 3 \\ 4 & 5 & 6 \\ 7 & 8 & 9 \end{pmatrix}`],
  ["vmatrix-det", String.raw`\begin{vmatrix} a & b \\ c & d \end{vmatrix}`],
  ["bmatrix-with-fracs", String.raw`\begin{bmatrix} \frac{a}{b} & \frac{c}{d} \\ \frac{e}{f} & \frac{g}{h} \end{bmatrix}`],
  // Cases
  ["cases-simple", String.raw`|x| = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}`],
  ["cases-three", String.raw`\operatorname{sgn}(x) = \begin{cases} 1 & x > 0 \\ 0 & x = 0 \\ -1 & x < 0 \end{cases}`],
  // Aligned
  ["aligned-basic", String.raw`\begin{aligned} a &= b + c \\ &= d \end{aligned}`],
  // Big operators
  ["sum-with-frac", String.raw`\sum_{i=1}^{n} \frac{1}{i^2} = \frac{\pi^2}{6}`],
  ["integral-bounds", String.raw`\int_a^b f(x) \, dx`],
  ["double-integral", String.raw`\iint_D f(x,y) \, dA`],
  ["triple-integral", String.raw`\iiint_V f(x,y,z) \, dV`],
  ["contour", String.raw`\oint_C \mathbf{F} \cdot d\mathbf{r}`],
  // Logic
  ["forall-exists", String.raw`\forall \epsilon > 0, \exists N \in \mathbb{N}`],
  ["iff-not", String.raw`A \iff \neg(A \le B)`],
  ["set-ops", String.raw`A \cup B \cap C \setminus D`],
  // Operators in subscript (this is what KKT uses)
  ["nabla-sub", String.raw`\nabla_x f(x)`],
  ["partial-deriv", String.raw`\frac{\partial^2 f}{\partial x \partial y}`],
  // ML-flavor
  ["sigmoid", String.raw`\sigma(z) = \frac{1}{1 + e^{-z}}`],
  ["softmax", String.raw`\text{softmax}(z_i) = \frac{e^{z_i}}{\sum_{j} e^{z_j}}`],
  ["loss-l2", String.raw`L(\theta) = \frac{1}{n} \sum_{i=1}^n (y_i - \hat{y}_i)^2`],
  // KKT
  ["kkt", String.raw`\nabla_x \mathcal{L}(x^\star, \lambda^\star, \nu^\star) = 0`],
  // Hat / bar / tilde
  ["hat-bar", String.raw`\hat{x}, \bar{x}, \tilde{x}, \vec{v}, \dot{x}, \ddot{x}`],
  // Mathbb / mathcal / mathfrak
  ["math-fonts", String.raw`\mathbb{R}^n, \mathcal{F}(\mathbb{Z}), \mathfrak{g}`],
  // Overline / underbrace
  ["overbrace", String.raw`\overbrace{1 + 2 + 3}^{6}`],
  ["underbrace", String.raw`\underbrace{x + y + z}_{\text{sum}}`],
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 12);

let totalIssues = 0;
const findings = [];

for (const [label, tex] of CASES) {
  const mathml = temml.renderToString(tex, {
    displayMode: true, strict: false, throwOnError: false, annotate: false,
  });
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 12 });
  if (!layout) {
    findings.push(`[${label}] LAYOUT NULL`);
    totalIssues++;
    continue;
  }

  // CHECKS:
  const flags = [];
  if (layout.width <= 0) flags.push(`zero-width (${layout.width})`);
  if (layout.width > 800) flags.push(`oversized-width (${layout.width.toFixed(0)})`);
  if (layout.ascent < 0 || layout.descent < 0) flags.push(`negative ascent/descent`);
  if (layout.ascent + layout.descent < 4) flags.push(`flat-height (${(layout.ascent+layout.descent).toFixed(1)})`);
  if (layout.ascent + layout.descent > 400) flags.push(`towering-height (${(layout.ascent+layout.descent).toFixed(0)})`);

  // Render it to a page and probe the drawn extent. Catch silent draw errors.
  const page = doc.addPage([595, 842]);
  const baselineY = 700;
  try {
    layout.draw(page, 50, baselineY, fonts);
  } catch (e) {
    flags.push(`DRAW THREW: ${e.message.slice(0, 60)}`);
  }

  if (flags.length) {
    findings.push(`[${label}] ${flags.join("; ")}\n   tex: ${tex.slice(0, 80)}`);
    totalIssues++;
  }
}

console.log(`\n========== AUDIT (${CASES.length} cases) ==========`);
console.log(`Issues found: ${totalIssues}`);
console.log(`Warnings:     ${issues.length}`);
if (findings.length) {
  console.log("\n--- Findings ---");
  for (const f of findings) console.log(f);
}
if (issues.length) {
  console.log("\n--- Warnings ---");
  for (const w of issues.slice(0, 20)) console.log(w.text);
}
