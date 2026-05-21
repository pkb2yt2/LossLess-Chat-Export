import { JSDOM } from "jsdom";
import temml from "temml";
const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
const m = temml.renderToString(String.raw`f(x) = \sqrt{x^2+1} + \log(1+x^2) + e^{-x}`, { displayMode: true, strict: false, throwOnError: false, annotate: false });
console.log(m.replace(/></g, ">\n<"));
