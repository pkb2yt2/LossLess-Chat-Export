import { JSDOM } from "jsdom";
import temml from "temml";
const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
const m = temml.renderToString(String.raw`\text{read}(x) \Rightarrow \text{write}(x)`, { displayMode: true, strict: false, throwOnError: false, annotate: false });
console.log(m);
console.log("---");
const m2 = temml.renderToString(String.raw`A \iff \neg B`, { displayMode: true, strict: false, throwOnError: false, annotate: false });
console.log(m2);
