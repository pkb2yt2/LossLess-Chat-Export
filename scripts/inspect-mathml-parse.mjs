import temml from "temml";
import { JSDOM } from "jsdom";

const tex = String.raw`e^{i\pi} + 1 = 0`;
const mathml = temml.renderToString(tex, {
  displayMode: true,
  strict: false,
  throwOnError: false,
  annotate: false,
});

console.log("MathML:", mathml.slice(0, 300));

const dom = new JSDOM(`<!doctype html><body>${mathml}</body>`);
const doc = dom.window.document;
const math = doc.querySelector("math");
console.log("math?", !!math);
if (math) {
  console.log("math.localName:", math.localName);
  console.log("children count:", math.children.length);
  for (const c of math.children) {
    console.log("  child:", c.localName, c.children.length);
  }
}
