// Regression: ensure DOCX export survives MathML elements that mathml2omml
// doesn't support (mpadded, mphantom, menclose, etc.).
import { JSDOM } from "jsdom";
const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

// Capture warnings so we know fallbacks were exercised
const warnings = [];
console.warn = (...args) => {
  if (typeof args[0] === "string" && args[0].includes("[Lossless]")) {
    warnings.push(args.join(" "));
  }
};

const { texToOmmlComponent } = await import("../src/renderers/docx/math.ts");

// LaTeX constructs that Temml emits with mpadded/mphantom/menclose:
const cases = [
  ["phantom", String.raw`a \phantom{=} b`],
  ["hphantom", String.raw`a \hphantom{x} b`],
  ["vphantom", String.raw`a \vphantom{X} b`],
  ["rule", String.raw`a \rule{1cm}{2pt} b`],
  ["hspace", String.raw`a \hspace*{2em} b`],
  ["cancel", String.raw`\cancel{x+y}`],
  ["boxed", String.raw`\boxed{E = mc^2}`],
  ["overset", String.raw`\overset{?}{=}`],
  ["underset", String.raw`\underset{x \to 0}{\lim}`],
  // Edge: deeply nested constructs that combine multiple wrappers
  ["aligned-with-phantom", String.raw`\begin{aligned} a &= b \phantom{= c} \\ &= d \end{aligned}`],
];

let failures = 0;
for (const [label, tex] of cases) {
  try {
    const comp = texToOmmlComponent(tex, true);
    if (!comp) {
      console.log(`[${label}] returned null`);
      failures++;
    } else {
      console.log(`[${label}] OK`);
    }
  } catch (err) {
    console.log(`[${label}] THREW: ${err.message}`);
    failures++;
  }
}

console.log(`\n${failures} failures, ${warnings.length} warnings`);
if (warnings.length) {
  for (const w of warnings.slice(0, 10)) console.log(" - " + w);
}
process.exit(failures > 0 ? 1 : 0);
