// Repro: try to render block math through the actual PDF pipeline using jsdom.
import { JSDOM } from "jsdom";
import { PDFDocument } from "pdf-lib";
import temml from "temml";

// Polyfill DOMParser globally so math-render can use it.
const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

const tests = [
  String.raw`e^{i\pi} + 1 = 0`,
  String.raw`x = \frac{-b \pm \sqrt{b^2-4ac}}{2a}`,
  String.raw`\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}`,
  String.raw`\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}`,
  String.raw`i\hbar \frac{\partial}{\partial t}\Psi(\mathbf{r}, t) = \left[ -\frac{\hbar^2}{2m}\nabla^2 + V(\mathbf{r}, t)\right]\Psi(\mathbf{r}, t)`,
  String.raw`f(x)= \begin{cases} x^2, & x < 0 \\ \sin(\theta x), & 0 \le x < \pi \\ e^{-\sigma x}, & x \ge \pi \end{cases}`,
  String.raw`\begin{aligned}(a+b)^2 &= (a+b)(a+b) \\ &= a^2 + 2ab + b^2\end{aligned}`,
];

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 12);

for (const tex of tests) {
  console.log("\n===", tex);
  const mathml = temml.renderToString(tex, {
    displayMode: true,
    strict: false,
    throwOnError: false,
    annotate: false,
  });
  console.log("mathml len:", mathml.length);
  const layout = layoutMathFromMathML(mathml, { ...fonts, size: 12 });
  console.log("layout?", !!layout);
  if (layout) {
    console.log("size:", { w: layout.width, asc: layout.ascent, desc: layout.descent });
    const page = doc.addPage([595, 842]);
    try {
      layout.draw(page, 50, 700, fonts);
      console.log("DRAW OK");
    } catch (err) {
      console.log("DRAW THROW:", err.message);
    }
  }
}
