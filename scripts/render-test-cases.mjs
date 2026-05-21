// Render every audit test case as a labeled multi-page PDF for visual review.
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
  // From user screenshots
  ["A=3(0.99)^2(0.01)+(0.99)^3", String.raw`A = 3(0.99)^2 (0.01) + (0.99)^3`],
  ["zxid=(epoch,counter)", String.raw`\text{zxid} = (\text{epoch}, \text{counter})`],
  ["AvsB-iff", String.raw`A\|B \iff \neg(A \le B) \wedge \neg(B \le A)`],
  ["read-implies-write", String.raw`\text{read}(x) \Rightarrow \text{latest\_completed\_write}(x)`],
  ["T-gossip", String.raw`T_{gossip} = O(\log N)`],
  ["Q-floor", String.raw`Q = \lfloor N/2 \rfloor + 1`],
  ["majority", String.raw`\text{majority}(N) = \lceil N/2 \rceil + 1`],
  ["hessian", String.raw`\nabla^2 f(x) = \begin{bmatrix} \frac{\partial^2 f}{\partial x_1^2} & \frac{\partial^2 f}{\partial x_1 \partial x_2} & \cdots & \frac{\partial^2 f}{\partial x_1 \partial x_n} \\ \frac{\partial^2 f}{\partial x_2 \partial x_1} & \frac{\partial^2 f}{\partial x_2^2} & \cdots & \frac{\partial^2 f}{\partial x_2 \partial x_n} \\ \vdots & \vdots & \ddots & \vdots \\ \frac{\partial^2 f}{\partial x_n \partial x_1} & \frac{\partial^2 f}{\partial x_n \partial x_2} & \cdots & \frac{\partial^2 f}{\partial x_n^2} \end{bmatrix}`],
  ["kkt-grad", String.raw`\nabla_x \mathcal{L}(x^\star, \lambda^\star, \nu^\star) = 0`],
  ["kkt-conditions", String.raw`g_i(x^\star) \le 0, \quad h_j(x^\star) = 0, \quad \lambda_i^\star \ge 0, \quad \lambda_i^\star g_i(x^\star) = 0`],
  ["triangle-ineq", String.raw`\|x + y\| \le \|x\| + \|y\|`],
  ["jensen", String.raw`f(\mathbb{E}[X]) \le \mathbb{E}[f(X)]`],
  ["cauchy-schwarz", String.raw`|\langle x, y \rangle| \le \|x\|_2 \|y\|_2`],
  ["am-gm", String.raw`\frac{x_1 + x_2 + \cdots + x_n}{n} \ge \sqrt[n]{x_1 x_2 \cdots x_n}`],
  ["convex-def", String.raw`f(\theta x + (1-\theta) y) \le \theta f(x) + (1-\theta) f(y)`],
  ["abs-cases", String.raw`|x| = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}`],
  ["sgn-cases", String.raw`\operatorname{sgn}(x) = \begin{cases} 1 & x > 0 \\ 0 & x = 0 \\ -1 & x < 0 \end{cases}`],
  ["double-int", String.raw`\iint_D f(x,y) \, dA`],
  ["triple-int", String.raw`\iiint_V f(x,y,z) \, dV`],
  ["contour-int", String.raw`\oint_C \mathbf{F} \cdot d\mathbf{r}`],
  ["sigmoid", String.raw`\sigma(z) = \frac{1}{1 + e^{-z}}`],
  ["softmax", String.raw`\text{softmax}(z_i) = \frac{e^{z_i}}{\sum_{j=1}^{K} e^{z_j}}`],
  ["sum-inf", String.raw`\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}`],
  ["binom-formula", String.raw`\binom{n}{k} = \frac{n!}{k!(n-k)!}`],
  ["euler-identity", String.raw`e^{i\pi} + 1 = 0`],
  ["schrodinger", String.raw`i\hbar \frac{\partial}{\partial t}\Psi(\mathbf{r}, t) = \left[ -\frac{\hbar^2}{2m}\nabla^2 + V(\mathbf{r}, t)\right]\Psi(\mathbf{r}, t)`],
  ["aligned-derivation", String.raw`\begin{aligned}(a+b)^2 &= (a+b)(a+b) \\ &= a^2 + 2ab + b^2\end{aligned}`],
];

const doc = await PDFDocument.create();
const titleFont = await doc.embedFont(StandardFonts.HelveticaBold);
const srcFont = await doc.embedFont(StandardFonts.Courier);
const fonts = await embedMathFonts(doc, 16);

const PAGE_W = 595.28, PAGE_H = 841.89, MARGIN = 50;
let page = doc.addPage([PAGE_W, PAGE_H]);
let y = PAGE_H - MARGIN;

for (const [label, tex] of cases) {
  const mathml = temml.renderToString(tex, { displayMode: true, strict: false, throwOnError: false, annotate: false });
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 16 });
  if (!layout) continue;

  const totalH = 16 + 14 + layout.ascent + layout.descent + 20;
  if (y - totalH < MARGIN) {
    page = doc.addPage([PAGE_W, PAGE_H]);
    y = PAGE_H - MARGIN;
  }

  // Label
  page.drawText(label, { x: MARGIN, y: y - 12, font: titleFont, size: 11, color: rgb(0.1, 0.3, 0.6) });
  y -= 16;
  // Source (one line, truncated)
  const src = tex.length > 90 ? tex.slice(0, 87) + "..." : tex;
  page.drawText(src, { x: MARGIN, y: y - 10, font: srcFont, size: 8, color: rgb(0.4, 0.4, 0.4) });
  y -= 14;
  // Math
  const mathX = MARGIN + 20;
  const baselineY = y - layout.ascent;
  try {
    layout.draw(page, mathX, baselineY, { ...fonts, size: 16 });
  } catch (e) {
    page.drawText(`[DRAW FAIL: ${e.message}]`, { x: mathX, y: baselineY, font: srcFont, size: 10, color: rgb(0.8, 0.1, 0.1) });
  }
  // Draw a thin baseline reference line so I can spot misalignments
  page.drawLine({
    start: { x: mathX - 5, y: baselineY },
    end: { x: mathX + layout.width + 5, y: baselineY },
    thickness: 0.2,
    color: rgb(0.8, 0.8, 0.8),
  });
  y -= layout.ascent + layout.descent + 16;
  // Separator
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.3, color: rgb(0.92, 0.92, 0.92) });
  y -= 4;
}

writeFileSync("D:/tmp/LossLess_temp/render-test-cases.pdf", await doc.save());
console.log("Wrote D:/tmp/LossLess_temp/render-test-cases.pdf");
