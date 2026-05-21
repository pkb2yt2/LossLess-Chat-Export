// Probe what happens when we actually layout the user's prose-math
// "A‖B⇔¬(A≤B)∧¬(B≤A)" through the math renderer.
import { JSDOM } from "jsdom";
import { PDFDocument, StandardFonts } from "pdf-lib";
import temml from "temml";

const jsdom = new JSDOM(`<!doctype html><body></body>`);
globalThis.DOMParser = jsdom.window.DOMParser;
globalThis.document = jsdom.window.document;
globalThis.window = jsdom.window;

// Capture unmapped warnings
const unmapped = [];
const origWarn = console.warn.bind(console);
console.warn = (...args) => {
  if (typeof args[0] === "string" && args[0].includes("unmapped")) {
    unmapped.push(args.slice(1).join(" "));
    return;
  }
  origWarn(...args);
};

const { embedMathFonts, layoutMathFromMathML } = await import(
  "../src/renderers/pdf/math-render.ts"
);

const tex = String.raw`A\|B \iff \neg(A \le B) \wedge \neg(B \le A)`;
const mathml = temml.renderToString(tex, {
  displayMode: true, strict: false, throwOnError: false, annotate: false,
});

console.log("\nMathML:");
console.log(mathml);

const doc = await PDFDocument.create();
const fonts = await embedMathFonts(doc, 12);
const layout = layoutMathFromMathML(mathml, { ...fonts, size: 12 });
console.log("\nLayout?", !!layout);

if (unmapped.length) {
  console.log("\nUnmapped during layout:");
  for (const u of unmapped) console.log("  " + u);
}

// Also try the Symbol-encoding test for each char in the source
const charsToTest = ["⇔", "‖", "¬", "≤", "∧", "⇒", "∥"];
const symbol = fonts.symbol;
console.log("\nDirect Symbol-font encode test:");
for (const ch of charsToTest) {
  try {
    symbol.encodeText(ch);
    const w = symbol.widthOfTextAtSize(ch, 12);
    console.log(`  OK   ${ch}  width=${w.toFixed(2)}`);
  } catch (err) {
    console.log(`  FAIL ${ch}  ${err.message.slice(0, 60)}`);
  }
}
