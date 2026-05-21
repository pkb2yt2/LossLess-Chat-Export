import { JSDOM } from "jsdom";
import temml from "temml";
const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

const tex = String.raw`A = 3(0.99)^2(0.01) + (0.99)^3`;
const mathml = temml.renderToString(tex, {
  displayMode: true, strict: false, throwOnError: false, annotate: false,
});
console.log(mathml);
