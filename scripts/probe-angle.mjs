import { JSDOM } from "jsdom";
import temml from "temml";
const j = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = j.window.DOMParser;
const m = temml.renderToString(String.raw`\langle u + v, w \rangle`, { displayMode: true, strict: false, throwOnError: false, annotate: false });
console.log(m);
