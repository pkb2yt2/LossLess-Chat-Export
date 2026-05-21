import { JSDOM } from "jsdom";
import temml from "temml";
const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;

const cases = [
  String.raw`\log(1 + x^2)`,
  String.raw`P(B|A)`,
  String.raw`p(x_i|\theta)`,
  String.raw`P(A \cap B) = P(A|B) P(B)`,
  String.raw`\log p(x|\theta)`,
  String.raw`\sin(x) + \cos(y)`,
];

for (const tex of cases) {
  console.log("=== tex:", tex);
  const m = temml.renderToString(tex, { displayMode: false, strict: false, throwOnError: false, annotate: false });
  console.log(m.replace(/<math[^>]*>/, "").replace(/<\/math>/, ""));
  console.log();
}
