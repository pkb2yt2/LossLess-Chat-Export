import temml from "temml";

const tests = [
  String.raw`\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}`,
  String.raw`e^{i\pi} + 1 = 0`,
  String.raw`x = \frac{-b \pm \sqrt{b^2-4ac}}{2a}`,
  String.raw`\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}`,
];

for (const tex of tests) {
  console.log("TEX:", tex);
  const out = temml.renderToString(tex, {
    displayMode: true,
    strict: false,
    throwOnError: false,
    annotate: false,
  });
  console.log("OUT:", out);
  console.log("---");
}
