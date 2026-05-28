// LaTeX → MathML → OMML → docx XmlComponent
//
// Pipeline:
//   • Temml renders LaTeX → MathML
//   • mathml2omml converts MathML → OMML string
//   • xml-js parses the OMML string into a JSON tree
//   • docx's convertToXmlComponent turns the tree into a usable XmlComponent
//
// IMPORTANT: we cannot use ImportedXmlComponent.fromXmlString() directly —
// it calls convertToXmlComponent on the *xml-js root wrapper*, which has no
// `.name`, producing a stray <undefined>...</undefined> element that
// corrupts the DOCX. We drill into elements[0] first.

import temml from "temml";
import { mml2omml } from "mathml2omml";
import {
  convertToXmlComponent,
  Paragraph,
  type ImportedXmlComponent,
} from "docx";
import { xml2js } from "xml-js";

// Zero-width / invisible chars that .trim() doesn't remove but that defeat
// startsWith("$") and also make Temml report "position 2" errors.
const INVISIBLE_TRIM_RE = /^[​‌‍﻿⁠ \s]+|[​‌‍﻿⁠ \s]+$/g;

function stripMathDelimiters(tex: string): string {
  let s = tex.replace(INVISIBLE_TRIM_RE, "");
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith("\\(") && s.endsWith("\\)")) { s = s.slice(2, -2).replace(INVISIBLE_TRIM_RE, ""); changed = true; }
    else if (s.startsWith("\\[") && s.endsWith("\\]")) { s = s.slice(2, -2).replace(INVISIBLE_TRIM_RE, ""); changed = true; }
    else if (s.startsWith("$$") && s.endsWith("$$") && s.length >= 4) { s = s.slice(2, -2).replace(INVISIBLE_TRIM_RE, ""); changed = true; }
    else if (s.startsWith("$") && s.endsWith("$") && s.length >= 2) { s = s.slice(1, -1).replace(INVISIBLE_TRIM_RE, ""); changed = true; }
  }
  return s;
}

function texToMathML(tex: string, displayMode: boolean): string {
  tex = stripMathDelimiters(tex);
  const fallback = `<math xmlns="http://www.w3.org/1998/Math/MathML"><mtext>${escapeXml(tex)}</mtext></math>`;
  try {
    const raw = temml.renderToString(tex, {
      displayMode,
      strict: false,
      throwOnError: false,
      annotate: false,
    });
    // Temml's `throwOnError: false` mode returns a `<span class="temml-error">`
    // wrapper when the TeX is unrenderable — feeding that to mathml2omml would
    // either crash or emit garbage. Fall back to wrapping the source as <mtext>
    // so the equation at least appears as readable text.
    if (/class\s*=\s*["']temml-error["']/.test(raw)) return fallback;
    return sanitizeMathMLForOmml(raw);
  } catch {
    return fallback;
  }
}

// mathml2omml only handles a subset of MathML 3. Some elements Temml emits —
// <mpadded>, <mphantom>, <menclose>, <merror>, <maction>, <mstyle> with
// nonstandard attrs — make mathml2omml throw "Type not supported: X".
// Strategy: flatten these wrappers to just their children. They're visual
// hints (spacing, phantom width, highlight) that mathml2omml can't realize
// anyway, so dropping the wrapper preserves the actual content.
function sanitizeMathMLForOmml(mathml: string): string {
  let out = mathml;
  // Tags whose opening + closing are dropped, keeping the content between.
  const flattenTags = ["mpadded", "mphantom", "menclose", "merror", "maction"];
  for (const tag of flattenTags) {
    // Drop <tag …>…</tag>, keep inner content
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, "g");
    const closeRe = new RegExp(`</${tag}>`, "g");
    out = out.replace(openRe, "").replace(closeRe, "");
    // Also handle self-closing form
    const selfRe = new RegExp(`<${tag}\\b[^>]*/>`, "g");
    out = out.replace(selfRe, "");
  }
  // <mstyle> sometimes carries attributes mathml2omml chokes on. Strip the
  // wrapper but keep children.
  out = out.replace(/<mstyle\b[^>]*>/g, "").replace(/<\/mstyle>/g, "");
  // <semantics> & <annotation> — keep <semantics> content but drop annotations.
  out = out.replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/g, "");
  out = out.replace(/<annotation-xml\b[^>]*>[\s\S]*?<\/annotation-xml>/g, "");
  out = out.replace(/<semantics\b[^>]*>/g, "").replace(/<\/semantics>/g, "");
  // Empty <mrow></mrow> after flattening — harmless but cleaner to drop.
  out = out.replace(/<mrow\s*\/>/g, "");
  return out;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// mathml2omml has a serializer bug where literal < > & in text content
// (e.g. "0 < x" or "n > 1") are not escaped inside <m:t>...</m:t>. Walk the
// OMML string and escape unsafe chars inside m:t text spans before handing
// to xml-js. We only touch text inside <m:t> elements; structural XML is
// left alone.
function escapeUnsafeMtText(omml: string): string {
  // Match <m:t ...>text</m:t> with possible attributes; escape the text.
  return omml.replace(
    /<m:t\b([^>]*)>([\s\S]*?)<\/m:t>/g,
    (_match, attrs, text) => {
      // text may already contain valid entities like &amp; — be careful not
      // to double-escape. Strategy: decode known entities first, then re-encode.
      const decoded = (text as string)
        .replace(/&lt;/g, "\x00LT\x00")
        .replace(/&gt;/g, "\x00GT\x00")
        .replace(/&amp;/g, "\x00AMP\x00")
        .replace(/&quot;/g, "\x00QUOT\x00")
        .replace(/&apos;/g, "\x00APOS\x00");
      // Now escape raw < > & " '
      const escaped = decoded
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
      // Restore preserved entities.
      const restored = escaped
        .replace(/\x00LT\x00/g, "&lt;")
        .replace(/\x00GT\x00/g, "&gt;")
        .replace(/\x00AMP\x00/g, "&amp;")
        .replace(/\x00QUOT\x00/g, "&quot;")
        .replace(/\x00APOS\x00/g, "&apos;");
      return `<m:t${attrs}>${restored}</m:t>`;
    }
  );
}

interface XmlJsElement {
  type?: string;
  name?: string;
  elements?: XmlJsElement[];
  attributes?: Record<string, string>;
}

interface XmlJsRoot {
  elements?: XmlJsElement[];
}

// Parse OMML string → docx XmlComponent. Handles xml-js's wrapper-root quirk
// by drilling into elements[0] before calling convertToXmlComponent.
// Returns null on parse failure so the caller can substitute a text fallback.
function ommlStringToComponent(omml: string, sourceTex?: string): ImportedXmlComponent | null {
  try {
    const parsed = xml2js(omml, { compact: false }) as XmlJsRoot;
    const firstEl = parsed.elements?.[0];
    if (!firstEl) return null;
    return convertToXmlComponent(firstEl as never) as ImportedXmlComponent;
  } catch (err) {
    if (typeof console !== "undefined") {
      const msg = err instanceof Error ? err.message : String(err);
      // Try to extract Column: N from messages like "Unexpected close tag Line: 0 Column: 1063 Char: >"
      const colMatch = msg.match(/Column:\s*(\d+)/i);
      let snippet = "";
      if (colMatch) {
        const col = parseInt(colMatch[1], 10);
        const start = Math.max(0, col - 40);
        const end = Math.min(omml.length, col + 40);
        snippet = omml.slice(start, end);
      }
      console.warn(
        "[Lossless] OMML parse failed; substituting text fallback.\n" +
          "  message:  " + msg + "\n" +
          (sourceTex ? "  tex:      " + sourceTex.slice(0, 200) + "\n" : "") +
          (snippet ? "  around:   ..." + snippet + "...\n" : "") +
          "  ommlLen:  " + omml.length
      );
    }
    return null;
  }
}

// Last-resort: build a hand-crafted OMML for the raw LaTeX text.
// Word still treats this as a math object so it remains "editable", even
// though it's not typeset.
function plainTextOmml(tex: string, displayMode: boolean): ImportedXmlComponent {
  const safe = escapeXml(tex);
  const omml = displayMode
    ? `<m:oMathPara ${M_NS}><m:oMath ${M_NS}><m:r><m:t xml:space="preserve">${safe}</m:t></m:r></m:oMath></m:oMathPara>`
    : `<m:oMath ${M_NS}><m:r><m:t xml:space="preserve">${safe}</m:t></m:r></m:oMath>`;
  // This shape is hand-crafted to be well-formed; ommlStringToComponent will
  // succeed. If somehow it doesn't, fall back to an empty placeholder.
  const comp = ommlStringToComponent(omml);
  if (comp) return comp;
  // Absolute last resort: an empty oMath element.
  const empty = ommlStringToComponent(`<m:oMath ${M_NS}/>`);
  return empty!; // by construction, this will never fail
}

const M_NS = `xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`;

// Memoize OMML output by tex+mode. Conversation often repeats equations
// (e.g. variable definitions). Caching saves a Temml + mathml2omml + xml-js
// round-trip per duplicate.
const ommlStringCache = new Map<string, string>();

function texToOmmlString(tex: string, displayMode: boolean): string {
  const key = `${displayMode ? "D" : "I"}:${tex}`;
  const cached = ommlStringCache.get(key);
  if (cached) return cached;

  // Special-case constructs that mathml2omml mishandles: cases, aligned, align.
  // We build a native OMML matrix manually, with each cell converted via the
  // normal Temml→mathml2omml path (cells are simple expressions that work).
  const special = tryBuildSpecialOmml(tex, displayMode);
  if (special) {
    ommlStringCache.set(key, special);
    return special;
  }

  const mathml = texToMathML(tex, displayMode);
  let omml: string;
  try {
    omml = mml2omml(mathml);
  } catch (err) {
    if (typeof console !== "undefined") {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Lossless] mml2omml failed (${msg.slice(0, 80)}); using text fallback for: ${tex.slice(0, 80)}`);
    }
    omml = `<m:oMath ${M_NS}><m:r><m:t xml:space="preserve">${escapeXml(tex)}</m:t></m:r></m:oMath>`;
  }
  omml = escapeUnsafeMtText(omml);
  omml = ensureMathNamespace(omml);
  const wrapped = displayMode
    ? `<m:oMathPara ${M_NS}>${omml}</m:oMathPara>`
    : omml;
  ommlStringCache.set(key, wrapped);
  return wrapped;
}

// Detect and convert TeX environments that mathml2omml mishandles.
//   - cases, dcases     → wrapped with left brace
//   - aligned, align(*) → no delimiters
//   - gather(*)         → centered, no delimiters
//   - split             → no delimiters
//
// Strategy: locate the env, render the prefix and suffix as ordinary OMML,
// and the env as native OMML matrix. Concatenate inside one <m:oMath>.
// This handles "f(x)= \begin{cases}...\end{cases}" properly.
function tryBuildSpecialOmml(tex: string, displayMode: boolean): string | null {
  const casesEnv = matchEnv(tex, ["cases", "dcases"]);
  if (casesEnv) {
    return assembleWithEnv(tex, casesEnv, displayMode, "cases");
  }
  const alignedEnv = matchEnv(tex, ["aligned", "align", "align*", "gather", "gather*", "split"]);
  if (alignedEnv) {
    return assembleWithEnv(tex, alignedEnv, displayMode, "aligned");
  }
  return null;
}

function matchEnv(tex: string, names: string[]): { name: string; body: string; start: number; end: number } | null {
  const namePattern = names.map(n => n.replace(/\*/g, "\\*")).join("|");
  const re = new RegExp(`\\\\begin\\{(${namePattern})\\}([\\s\\S]*?)\\\\end\\{\\1\\}`);
  const m = tex.match(re);
  if (!m) return null;
  return {
    name: m[1],
    body: m[2],
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  };
}

function assembleWithEnv(
  tex: string,
  env: { name: string; body: string; start: number; end: number },
  displayMode: boolean,
  envKind: "cases" | "aligned"
): string {
  const prefix = tex.slice(0, env.start).trim();
  const suffix = tex.slice(env.end).trim();

  const envInner = envKind === "cases"
    ? buildCasesInnerOmml(env.body)
    : buildAlignedInnerOmml(env.body);

  const prefixInner = prefix ? subExprToInnerOmml(prefix) : "";
  const suffixInner = suffix ? subExprToInnerOmml(suffix) : "";

  const oMath = `<m:oMath ${M_NS}>${prefixInner}${envInner}${suffixInner}</m:oMath>`;
  return displayMode ? `<m:oMathPara ${M_NS}>${oMath}</m:oMathPara>` : oMath;
}

// Convert a single sub-expression (LaTeX, no environment) into OMML bare
// (just <m:oMath>...</m:oMath> inner content, namespace stripped). On
// failure, returns text-fallback OMML for that sub-expression.
function subExprToInnerOmml(tex: string): string {
  const trimmed = stripMathDelimiters(tex);
  if (!trimmed) return "";
  try {
    const rawMathml = temml.renderToString(trimmed, {
      displayMode: false,
      strict: false,
      throwOnError: false,
      annotate: false,
    });
    const mathml = sanitizeMathMLForOmml(rawMathml);
    let omml = mml2omml(mathml);
    omml = escapeUnsafeMtText(omml);
    // Extract everything between <m:oMath> and </m:oMath>; drop namespace decl.
    const m = omml.match(/<m:oMath\b[^>]*>([\s\S]*?)<\/m:oMath>/);
    return m ? m[1] : `<m:r><m:t xml:space="preserve">${escapeXml(trimmed)}</m:t></m:r>`;
  } catch {
    return `<m:r><m:t xml:space="preserve">${escapeXml(trimmed)}</m:t></m:r>`;
  }
}

// Build OMML inner content (no <m:oMath> wrapper, no namespace decl) for the
// inside of \begin{cases}...\end{cases}. Wrapped in left brace delimiter.
function buildCasesInnerOmml(body: string): string {
  const rows = body
    .split(/\\\\/)
    .map(r => r.trim())
    .filter(r => r.length > 0)
    .map(r => r.split("&").map(c => c.trim()));
  const maxCols = Math.max(2, ...rows.map(r => r.length));
  let mr = "";
  for (const row of rows) {
    let cells = "";
    for (let i = 0; i < maxCols; i++) {
      const cellTex = row[i] ?? "";
      cells += `<m:e>${subExprToInnerOmml(cellTex)}</m:e>`;
    }
    mr += `<m:mr>${cells}</m:mr>`;
  }
  const matrix = `<m:m><m:mPr><m:baseJc m:val="center"/><m:plcHide m:val="on"/></m:mPr>${mr}</m:m>`;
  const dPr = `<m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/></m:dPr>`;
  return `<m:d>${dPr}<m:e>${matrix}</m:e></m:d>`;
}

// Build OMML inner content for \begin{aligned}...\end{aligned} (or align/gather).
function buildAlignedInnerOmml(body: string): string {
  const rows = body
    .split(/\\\\/)
    .map(r => r.trim())
    .filter(r => r.length > 0)
    .map(r => r.split("&").map(c => c.trim()));
  const maxCols = Math.max(1, ...rows.map(r => r.length));
  let mr = "";
  for (const row of rows) {
    let cells = "";
    for (let i = 0; i < maxCols; i++) {
      const cellTex = row[i] ?? "";
      cells += `<m:e>${subExprToInnerOmml(cellTex)}</m:e>`;
    }
    mr += `<m:mr>${cells}</m:mr>`;
  }
  return `<m:m><m:mPr><m:baseJc m:val="center"/><m:plcHide m:val="on"/></m:mPr>${mr}</m:m>`;
}

export function texToOmmlComponent(tex: string, displayMode: boolean): ImportedXmlComponent {
  const comp = ommlStringToComponent(texToOmmlString(tex, displayMode), tex);
  if (comp) return comp;
  return plainTextOmml(tex, displayMode);
}

function ensureMathNamespace(omml: string): string {
  // If the m: namespace isn't already declared on the root element, add it.
  // Find the first opening tag and check.
  const match = omml.match(/^\s*<([\w:]+)([^>]*)>/);
  if (!match) return omml;
  const attrs = match[2];
  if (/xmlns:m\s*=/.test(attrs)) return omml;
  return omml.replace(/^\s*<([\w:]+)/, `<$1 ${M_NS}`);
}

export function blockMathParagraph(tex: string): Paragraph {
  return new Paragraph({
    children: [texToOmmlComponent(tex, true)],
  });
}
