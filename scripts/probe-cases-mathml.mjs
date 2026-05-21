import { JSDOM } from "jsdom";
import temml from "temml";
const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
const m = temml.renderToString(String.raw`|x| = \begin{cases} x, & x \ge 0 \\ -x, & x < 0 \end{cases}`, { displayMode: true, strict: false, throwOnError: false, annotate: false });
console.log(m.replace(/></g, ">\n<"));
