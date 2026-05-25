// Gemini adapter — runs as a content script on gemini.google.com.
//
// Strategy (mirrors the ChatGPT/Claude adapters):
//   1. Read the conversation ID from the URL.
//   2. Fetch the conversation from Gemini's own backend (same-origin, cookies
//      attach automatically) — preferred path because it gives us raw text
//      without DOM/render lossage.
//   3. If the API path doesn't work (auth shape unknown, gated account, etc.),
//      fall back to scraping the rendered DOM.
//   4. Walk the message tree → markdown → AST.
//
// IMPORTANT: this is a stub. The actual API shape, URL pattern, and DOM
// selectors need to be determined by inspecting a live Gemini chat. Once
// that's known, fill in:
//   • getConversationIdFromUrl()    — URL pattern
//   • fetchConversation()           — API endpoint + auth
//   • extractMarkdown() / DOM scrape — message-tree shape

import { parseMarkdown } from "../lib/markdown-parser";
import type { Block, Conversation, ImageBlock, Message, Role } from "../ast/types";

function emitProgress(
  phase: "auth" | "fetch" | "parse" | "walk",
  completed?: number,
  total?: number,
  label?: string,
): void {
  chrome.runtime.sendMessage({ kind: "ast-progress", phase, completed, total, label })
    .catch(() => { /* ignore */ });
}

// --- URL helpers ------------------------------------------------------------

function getConversationIdFromUrl(): string | null {
  // Observed pattern: https://gemini.google.com/u/<N>/app/<id>
  // where <id> is a 16-char hex string. We also accept paths without the
  // /u/<N>/ account prefix and paths using /chat/ in case Google changes it.
  const m = location.pathname.match(/\/(?:u\/\d+\/)?(?:app|chat)\/([A-Za-z0-9_-]{8,})/);
  return m ? m[1] : null;
}

// --- Auth bootstrap ---------------------------------------------------------
//
// Gemini's batchexecute RPCs require three values baked into the page's
// inline bootstrap script (window.WIZ_global_data). We read them once per
// conversation walk.
//
//   bl   — build label, goes in the URL query as `bl=...`
//   at   — XSRF token (window.WIZ_global_data.SNlM0e), goes in the POST body
//   sid  — session id, goes in the URL query as `f.sid=...`
//
// These rotate per page load but are stable for the duration of one chat.

interface WizGlobalData {
  SNlM0e?: string;  // at / XSRF token
  cfb2h?: string;   // bl / build label
  FdrFJe?: string;  // f.sid / session id
  [k: string]: unknown;
}

interface GeminiAuth {
  bl: string;
  at: string;
  sid: string;
}

function readWizAuth(): GeminiAuth | null {
  const w = (window as unknown as { WIZ_global_data?: WizGlobalData }).WIZ_global_data;
  if (w?.SNlM0e && w?.cfb2h && w?.FdrFJe) {
    return { bl: w.cfb2h, at: w.SNlM0e, sid: w.FdrFJe };
  }
  // Fallback: parse from inline scripts (sometimes the global is set later).
  const html = document.documentElement.outerHTML;
  const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
  const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
  const sid = html.match(/"FdrFJe":"([^"]+)"/)?.[1];
  if (bl && at && sid) return { bl, at, sid };
  return null;
}

// --- API path (preferred) ---------------------------------------------------
//
// Gemini's UI calls Google's batchexecute RPC pattern. The request looks like:
//
//   POST https://gemini.google.com/u/<N>/_/BardChatUi/data/batchexecute
//        ?rpcids=<rpc>&bl=<bl>&hl=en&_reqid=<n>&f.sid=<sid>&rt=c
//   Content-Type: application/x-www-form-urlencoded
//   Body: f.req=<urlencoded-json>&at=<at>
//
// f.req shape: [[[rpcId, jsonArgs, null, "generic"]]]
//   - rpcId: 6-char Google-internal ID like "hNvQHb"
//   - jsonArgs: nested JSON-as-string, RPC-specific
//
// Response is XSSI-guarded with `)]}'\n` prefix. After stripping, it's a
// chunked envelope:
//   [["wrb.fr","<rpcId>","<inner-json-as-string>",null,null,null,"generic"],
//    ["di",<n>],
//    ["af.httprm",<n>,"<token>",<n>]]
//
// We pull `[0][2]` (the inner JSON string) and JSON.parse it for the payload.

// RPC ID for "load an existing conversation by id". Filled in once we
// capture it from a live DevTools Network panel. See README of this file.
//
// TODO: replace with the real RPC ID. Candidates to look for in the
// Network panel when navigating to an existing chat:
//   - rpcids=hNvQHb  (older Bard "fetchConversation")
//   - rpcids=...     (current Gemini equivalent)
const RPC_LOAD_CONVERSATION = "TODO_RPC_ID";

interface BatchExecuteResult {
  rpcId: string;
  payload: unknown; // already-parsed inner JSON
}

async function batchExecute(
  rpcId: string,
  args: unknown,
  auth: GeminiAuth,
): Promise<BatchExecuteResult | null> {
  // Mirror the path the Gemini UI uses, including the user-account segment
  // from the current URL (e.g. /u/1/). Without /u/<N>/ the call 404s for
  // multi-account users.
  const accountMatch = location.pathname.match(/^\/(u\/\d+)\//);
  const accountPrefix = accountMatch ? `/${accountMatch[1]}` : "";
  const url =
    `${accountPrefix}/_/BardChatUi/data/batchexecute` +
    `?rpcids=${encodeURIComponent(rpcId)}` +
    `&bl=${encodeURIComponent(auth.bl)}` +
    `&hl=en&_reqid=${Math.floor(Math.random() * 1_000_000)}` +
    `&f.sid=${encodeURIComponent(auth.sid)}` +
    `&rt=c`;

  // Build f.req in the nested-array shape batchexecute requires.
  const envelope = [[[rpcId, JSON.stringify(args), null, "generic"]]];
  const body = new URLSearchParams();
  body.set("f.req", JSON.stringify(envelope));
  body.set("at", auth.at);

  const resp = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      "x-same-domain": "1",
    },
    body: body.toString(),
  });
  if (!resp.ok) {
    throw new Error(`Gemini batchexecute ${rpcId} failed: ${resp.status}`);
  }
  const text = await resp.text();
  // Strip the XSSI guard. Sometimes it's `)]}'`, sometimes `)]}'\n`, and
  // sometimes the server emits a length prefix line first. Be tolerant.
  let body0 = text.replace(/^\)\]\}'\s*\n?/, "");
  // batchexecute responses can be chunked: each chunk is preceded by a
  // length-in-chars line. Strip those too.
  body0 = body0.replace(/^\d+\s*\n/gm, "").trim();
  let outer: unknown;
  try {
    outer = JSON.parse(body0);
  } catch (err) {
    throw new Error(`Gemini ${rpcId} response not JSON: ${(err as Error).message}; body[:120]=${body0.slice(0, 120)}`);
  }
  if (!Array.isArray(outer)) return null;
  for (const row of outer) {
    if (!Array.isArray(row)) continue;
    if (row[0] === "wrb.fr" && row[1] === rpcId && typeof row[2] === "string") {
      const inner = row[2];
      try {
        return { rpcId, payload: JSON.parse(inner) };
      } catch {
        return { rpcId, payload: inner };
      }
    }
  }
  return null;
}

interface GeminiConversationResponse {
  // Shape will be filled in once we see a real response. Likely a deeply
  // nested array; we'll map it to a sane structure in walkApiResponse().
  raw: unknown;
}

async function fetchConversationViaApi(id: string): Promise<GeminiConversationResponse | null> {
  emitProgress("auth");
  const auth = readWizAuth();
  if (!auth) {
    console.warn("[Lossless] Gemini auth tokens not found on page; falling back to DOM.");
    return null;
  }
  if (RPC_LOAD_CONVERSATION === "TODO_RPC_ID") {
    // RPC ID hasn't been captured yet — skip API path.
    return null;
  }
  emitProgress("fetch", 0, 1);
  try {
    // The args shape for the load-conversation RPC is unknown until we
    // capture a real request. Most Gemini RPCs take a top-level array with
    // the conversation id as the first element. We'll refine once we see
    // the real payload.
    const result = await batchExecute(RPC_LOAD_CONVERSATION, [id], auth);
    if (!result) return null;
    return { raw: result.payload };
  } catch (err) {
    console.warn("[Lossless] Gemini API path failed, falling back to DOM:", err);
    return null;
  }
}

function walkApiResponse(_r: GeminiConversationResponse): Message[] {
  // TODO: turn the raw RPC response into Message[]. Shape will be a deeply
  // nested array; we walk it once we know the indices.
  return [];
}

// --- DOM fallback -----------------------------------------------------------
//
// Gemini renders messages with Angular Web Components. After inspecting a real
// chat the relevant containers are:
//
//   <user-query>
//     ...
//     <p class="query-text-line"> hi </p>     ← actual prompt text
//   </user-query>
//
//   <model-response>
//     ...
//     <message-content>
//       <div class="markdown markdown-main-panel">
//         <p>, <ul>, <ol>, <pre>, <table>, <h2>, ...                ← rendered HTML
//         <code-block>                                              ← fenced code
//         <span class="math-inline" data-math="e^{i\pi}+1=0">       ← math source!
//       </div>
//     </message-content>
//   </model-response>
//
// We walk those subtrees and re-serialize to markdown. Math is recovered from
// the `data-math` attribute (Gemini stores LaTeX source there for accessibility),
// so we don't lose the source even though KaTeX has already rendered it.

interface ImageRef {
  id: string;            // matches placeholder marker in markdown
  src: string;           // blob: URL (we fetch later)
  alt: string;
}

interface DomMessage {
  role: Role;
  markdown: string;
  images: ImageRef[];    // images referenced via [[LOSSLESSIMG:id:IMGEND]] markers
}

// Marker used for image placeholders. Must be markdown-safe (no underscores,
// no asterisks). Same shape we used for Claude widgets but a different prefix
// so the two never collide.
const IMG_PLACEHOLDER_PREFIX = "LOSSLESSIMG:";
const IMG_PLACEHOLDER_SUFFIX = ":IMGEND";

let imgSeq = 0;
function nextImageId(): string {
  imgSeq += 1;
  return `I${imgSeq}T${Date.now().toString(36).replace(/_/g, "")}`;
}

function scrapeDom(): DomMessage[] {
  const turns: DomMessage[] = [];
  // Filter to elements that are actually inside a chat turn. Gemini's Angular
  // template instantiates ghost <user-query> shells for the input box, edit
  // mode, history previews, etc. The real chat turns live inside
  // .conversation-container. Without this filter a 2 MB chat scrapes 188
  // user-query shells, almost all empty, slowing the export down massively.
  const nodes = document.querySelectorAll(
    ".conversation-container user-query, .conversation-container model-response, " +
    "[data-test-id='conversation-turn'] user-query, [data-test-id='conversation-turn'] model-response"
  );
  // Fallback: if the conversation-container selector finds nothing (Gemini
  // could rename the class), walk the bare elements but keep going.
  const fallback = nodes.length === 0 ? document.querySelectorAll("user-query, model-response") : nodes;
  for (const node of fallback) {
    const tag = node.tagName.toLowerCase();
    const role: Role = tag === "user-query" ? "user" : "assistant";
    const container = role === "user"
      ? (node.querySelector(".query-text") || node)
      : (node.querySelector("message-content .markdown, message-content") || node);
    // Fast-path skip: if the container has no visible text and no images,
    // it's an empty shell — drop without walking the subtree.
    const textLen = (container.textContent ?? "").trim().length;
    const hasImg = node.querySelector("generated-image img, single-image img, message-content img");
    if (textLen === 0 && !hasImg) continue;
    const images: ImageRef[] = [];
    const ctx: WalkCtx = { listDepth: 0, inOrdered: [], orderedIndex: [], images };
    const markdownBody = nodeToMarkdown(container, ctx).trim();
    let markdown = markdownBody;
    // Some assistant turns put <generated-image> as a SIBLING of
    // <message-content>, not inside it. Walk those too. imageRefFromElement
    // dedups by src and returns null on a duplicate, so we never emit the
    // same image twice even if it sits inside both subtrees.
    if (role === "assistant") {
      const genImages = (node as Element).querySelectorAll("generated-image img, single-image img");
      for (const imgEl of genImages) {
        const ref = imageRefFromElement(imgEl as HTMLImageElement, ctx.images);
        if (ref) {
          markdown += `\n\n${IMG_PLACEHOLDER_PREFIX}${ref.id}${IMG_PLACEHOLDER_SUFFIX}`;
        }
      }
    }
    if (markdown || images.length > 0) turns.push({ role, markdown, images });
  }
  return turns;
}

// Build an ImageRef for an <img> if it has a usable src (blob: or http(s):)
// and isn't UI chrome. Returns null for:
//   • decorative images (katex-svg helpers, avatars, sparkle icons)
//   • duplicates within this message — we want at most ONE placeholder per
//     unique src so the same image never gets embedded twice.
function imageRefFromElement(img: HTMLImageElement, list: ImageRef[]): ImageRef | null {
  const src = img.getAttribute("src") || "";
  if (!src) return null;
  const cls = img.className || "";
  if (/katex-svg|sparkle|mavatar|user-icon|gbii|gb_W/.test(cls)) return null;
  if (img.getAttribute("aria-hidden") === "true" && !src.startsWith("blob:")) return null;
  // Already seen this exact image in this message? Skip — caller should not
  // emit a second placeholder.
  if (list.some(r => r.src === src)) return null;
  const id = nextImageId();
  const alt = img.getAttribute("alt") || "";
  const ref: ImageRef = { id, src, alt };
  list.push(ref);
  return ref;
}

// --- HTML → Markdown walker -------------------------------------------------
//
// Walks Gemini's rendered DOM and emits clean markdown. Per-element rules
// below; everything not specifically handled falls back to recursing into
// children with no surrounding markup.

function htmlToMarkdown(root: Element): string {
  // Kept for the non-image-emitting path; not used by scrapeDom anymore.
  return nodeToMarkdown(root, { listDepth: 0, inOrdered: [], orderedIndex: [], images: [] }).trim();
}

interface WalkCtx {
  listDepth: number;
  inOrdered: boolean[];     // stack: true at depth N means OL, false means UL
  orderedIndex: number[];   // current 1-based counter per OL depth
  images: ImageRef[];       // accumulator for image refs encountered
}

function nodeToMarkdown(node: Node, ctx: WalkCtx): string {
  if (node.nodeType === Node.TEXT_NODE) {
    // Preserve text content but normalize redundant whitespace runs. We don't
    // collapse line breaks here because <br> handling lives in the element path.
    return (node.textContent ?? "").replace(/[ \t]+/g, " ");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  // Skip accessibility-only labels Gemini injects ("You said", "Gemini said",
  // "Click to copy", etc.). They use Angular's cdk-visually-hidden helper.
  if (el.classList.contains("cdk-visually-hidden") || el.classList.contains("screen-reader-user-query-label")) {
    return "";
  }
  // Skip explicit "skip in export" markers we control.
  if (el.getAttribute("aria-hidden") === "true" && tag !== "math") return "";

  // Math: recover source LaTeX from data-math (Gemini sets it for a11y).
  // Two guards before we trust the attribute:
  //   (a) If we're inside a code block, never emit math. Gemini sometimes
  //       wraps `$VAR` shell expansions in math-inline spans even inside
  //       <code-block>, which would feed shell syntax to Temml.
  //   (b) Sanity-check the captured tex looks like LaTeX (has a backslash
  //       command or a {} group). Reject anything else as a false positive.
  if (el.classList.contains("math-inline") || el.classList.contains("katex")) {
    if (isInsideCode(el)) return el.textContent ?? "";
    const m = (el.getAttribute("data-math") || findMathSource(el))?.trim();
    if (m && looksLikeLatex(m)) return `$${m}$`;
    // data-math present but not LaTeX-ish → emit raw text, don't drop.
    if (m) return m;
    return "";
  }
  if (el.classList.contains("math-block") || el.classList.contains("math-display")) {
    if (isInsideCode(el)) return el.textContent ?? "";
    const m = (el.getAttribute("data-math") || findMathSource(el))?.trim();
    if (m && looksLikeLatex(m)) return `\n\n$$\n${m}\n$$\n\n`;
    if (m) return m;
    return "";
  }

  // Code blocks. Gemini wraps these in <code-block> with internal structure.
  if (tag === "code-block" || tag === "pre") {
    return serializeCodeBlock(el);
  }

  // Inline code.
  if (tag === "code") {
    // Only inline if NOT inside a <pre> (handled above). The text inside
    // shouldn't be re-escaped.
    return "`" + (el.textContent ?? "") + "`";
  }

  // Inline formatting.
  if (tag === "strong" || tag === "b") {
    return "**" + childrenToMarkdown(el, ctx) + "**";
  }
  if (tag === "em" || tag === "i") {
    return "*" + childrenToMarkdown(el, ctx) + "*";
  }
  if (tag === "s" || tag === "strike" || tag === "del") {
    return "~~" + childrenToMarkdown(el, ctx) + "~~";
  }
  if (tag === "u") {
    // Markdown has no underline; render as italic to preserve emphasis cue.
    return "*" + childrenToMarkdown(el, ctx) + "*";
  }
  if (tag === "a") {
    const href = el.getAttribute("href") || "";
    const txt = childrenToMarkdown(el, ctx).trim() || href;
    return href ? `[${txt}](${href})` : txt;
  }
  if (tag === "br") return "  \n";

  // Headings.
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = childrenToMarkdown(el, ctx).trim();
    return "\n\n" + "#".repeat(level) + " " + text + "\n\n";
  }

  // Paragraphs.
  if (tag === "p") {
    const text = childrenToMarkdown(el, ctx).trim();
    return text ? "\n\n" + text + "\n\n" : "";
  }

  // Lists.
  if (tag === "ul") return renderList(el, ctx, false);
  if (tag === "ol") return renderList(el, ctx, true);

  // Blockquote.
  if (tag === "blockquote") {
    const inner = childrenToMarkdown(el, ctx).trim();
    if (!inner) return "";
    const quoted = inner.split("\n").map(l => "> " + l).join("\n");
    return "\n\n" + quoted + "\n\n";
  }

  // Horizontal rule.
  if (tag === "hr") return "\n\n---\n\n";

  // Table.
  if (tag === "table") return renderTable(el, ctx);

  // <details> / <summary> — flatten to a labeled section.
  if (tag === "details") {
    const summary = el.querySelector("summary");
    const label = summary ? (summary.textContent ?? "").trim() : "Details";
    // Remove the summary so it doesn't double-emit when we recurse.
    if (summary) summary.remove();
    return "\n\n**" + label + "**\n\n" + childrenToMarkdown(el, ctx) + "\n\n";
  }

  // <img>. Emit a placeholder marker that buildConversation will replace
  // with a real ImageBlock (with fetched bytes) after the walk. Skip
  // UI-chrome images via imageRefFromElement's filters.
  if (tag === "img") {
    const ref = imageRefFromElement(el as HTMLImageElement, ctx.images);
    if (!ref) return "";
    return `\n\n${IMG_PLACEHOLDER_PREFIX}${ref.id}${IMG_PLACEHOLDER_SUFFIX}\n\n`;
  }

  // Default: recurse, no wrapping markup.
  return childrenToMarkdown(el, ctx);
}

function childrenToMarkdown(el: Element, ctx: WalkCtx): string {
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    out += nodeToMarkdown(child, ctx);
  }
  return out;
}

// Look up a KaTeX annotation as a fallback when data-math is missing.
// KaTeX always emits <annotation encoding="application/x-tex">...</annotation>.
function findMathSource(el: Element): string | null {
  const ann = el.querySelector('annotation[encoding="application/x-tex"]');
  return ann?.textContent ?? null;
}

// True if any ancestor is a code container. Used to suppress math wrapping
// inside code blocks — Gemini sometimes mis-tags `$VAR` shell expansions as
// math-inline even inside <code-block>, and feeding shell syntax to Temml
// produces noisy parse errors.
function isInsideCode(el: Element): boolean {
  let cur: Element | null = el.parentElement;
  while (cur) {
    const t = cur.tagName.toLowerCase();
    if (t === "code" || t === "pre" || t === "code-block") return true;
    cur = cur.parentElement;
  }
  return false;
}

// Conservative LaTeX detector. We accept math-inline spans only when their
// data-math content has at least one LaTeX-ish marker. Pure shell/code
// fragments fail this check.
function looksLikeLatex(s: string): boolean {
  if (!s) return false;
  // Reject shell/pipe-ish content even if it contains a backslash.
  if (/[|<>]\s*(?:sort|uniq|grep|awk|sed|head|tail|cat|tee|cut|tr|xargs|find)\b/i.test(s)) return false;
  // Has a backslash command, OR a sub/superscript with braces, OR explicit
  // LaTeX environment.
  if (/\\[A-Za-z]+/.test(s)) return true;
  if (/[_^]\{[^}]+\}/.test(s)) return true;
  if (/\\begin\{/.test(s)) return true;
  return false;
}

function serializeCodeBlock(el: Element): string {
  // <code-block> wraps a header (language label + copy buttons) and a
  // <code> body. Find the language hint and the raw code text.
  const langEl = el.querySelector("[data-test-id='code-block-language'], .code-block-decoration, .formatted-code-block-language");
  const lang = ((langEl?.textContent || "") || "").trim().toLowerCase();
  // Prefer the most-deeply-nested <code> for the actual content; otherwise
  // fall back to the element's textContent. We use textContent (not innerText)
  // so we don't collapse intentional whitespace.
  const codeEl = el.querySelector("code") || el;
  // textContent preserves \n inside <pre> blocks.
  const raw = codeEl.textContent ?? "";
  // Trim a single leading/trailing newline introduced by surrounding markup.
  const cleaned = raw.replace(/^\n/, "").replace(/\n$/, "");
  return "\n\n```" + lang + "\n" + cleaned + "\n```\n\n";
}

function renderList(el: Element, ctx: WalkCtx, ordered: boolean): string {
  const items = Array.from(el.children).filter(c => c.tagName.toLowerCase() === "li");
  const indent = "  ".repeat(ctx.listDepth);
  const newCtx: WalkCtx = {
    listDepth: ctx.listDepth + 1,
    inOrdered: [...ctx.inOrdered, ordered],
    orderedIndex: [...ctx.orderedIndex, 0],
    images: ctx.images, // shared accumulator — images live at the message level
  };
  let out = ctx.listDepth === 0 ? "\n\n" : "\n";
  for (let i = 0; i < items.length; i++) {
    const li = items[i];
    // Detect task-list checkbox (GFM): <li><input type="checkbox" checked/>...
    const cb = li.querySelector(":scope > input[type='checkbox'], :scope > p > input[type='checkbox']");
    let marker: string;
    if (cb) {
      marker = (cb as HTMLInputElement).checked ? "- [x]" : "- [ ]";
      cb.remove();
    } else if (ordered) {
      marker = `${i + 1}.`;
    } else {
      marker = "*";
    }
    const inner = childrenToMarkdown(li, newCtx).trim();
    // Indent subsequent lines so multi-line content stays under the bullet.
    const indented = inner.replace(/\n/g, "\n" + indent + "  ");
    out += indent + marker + " " + indented + "\n";
  }
  out += ctx.listDepth === 0 ? "\n" : "";
  return out;
}

function renderTable(el: Element, ctx: WalkCtx): string {
  const rows: string[][] = [];
  const aligns: ("left" | "center" | "right" | "none")[] = [];
  const headerRow = el.querySelector("thead tr");
  if (headerRow) {
    const cells = Array.from(headerRow.querySelectorAll("th, td"));
    rows.push(cells.map(c => cellToMarkdown(c, ctx)));
    for (const c of cells) {
      const a = (c as HTMLElement).style.textAlign || c.getAttribute("align") || "";
      aligns.push(a === "center" ? "center" : a === "right" ? "right" : a === "left" ? "left" : "none");
    }
  }
  for (const tr of el.querySelectorAll("tbody tr")) {
    const cells = Array.from(tr.querySelectorAll("th, td"));
    rows.push(cells.map(c => cellToMarkdown(c, ctx)));
  }
  if (rows.length === 0) return "";
  // Ensure header row exists; if Gemini emits <table> without <thead>, treat
  // the first row as header.
  if (!headerRow) {
    aligns.length = rows[0].length;
    for (let i = 0; i < aligns.length; i++) aligns[i] = "none";
  }
  const sep = aligns.map(a =>
    a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---"
  );
  const lines = [
    "| " + rows[0].join(" | ") + " |",
    "| " + sep.join(" | ") + " |",
    ...rows.slice(1).map(r => "| " + r.join(" | ") + " |"),
  ];
  return "\n\n" + lines.join("\n") + "\n\n";
}

function cellToMarkdown(c: Element, ctx: WalkCtx): string {
  // Single-line markdown: replace newlines with <br> would be ideal but
  // markdown tables don't tolerate them. Use spaces and pipe-escape.
  const text = childrenToMarkdown(c, ctx).trim();
  return text.replace(/\|/g, "\\|").replace(/\n+/g, " ");
}

// --- Image fetching ---------------------------------------------------------
//
// Gemini renders user uploads and AI-generated images as <img src="blob:...">
// pointing at the page's session blob store. Those blobs are reachable via
// fetch() from a content script since we're on the same origin. We capture
// the bytes and base64-encode them so they survive chrome.runtime.sendMessage
// (which JSON-serializes — Uint8Array would corrupt).

async function fetchImageBytes(src: string): Promise<{ bytesB64: string; mime?: string } | null> {
  try {
    const resp = await fetch(src, { credentials: "include" });
    if (!resp.ok) {
      console.warn(`[Lossless] gemini image fetch ${src.slice(0, 60)}… → ${resp.status}`);
      return null;
    }
    const mime = resp.headers.get("content-type") ?? undefined;
    const buf = await resp.arrayBuffer();
    return { bytesB64: arrayBufferToB64(buf), mime };
  } catch (err) {
    console.warn("[Lossless] gemini image fetch threw:", err);
    return null;
  }
}

function arrayBufferToB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(bin);
}

// Substitute LOSSLESSIMG markers in the parsed Block[] with real ImageBlocks.
// Matches the strategy we used (and removed) for Claude widgets, generalized.
// If image fetching failed (no entry in `fetched`), the marker is replaced
// with a placeholder text paragraph so the user sees the alt description
// instead of leaked marker tokens.
function substituteImages(
  blocks: Block[],
  refs: ImageRef[],
  fetched: Map<string, { bytesB64: string; mime?: string }>
): Block[] {
  if (refs.length === 0) return blocks;
  const refById = new Map(refs.map(r => [r.id, r]));
  const out: Block[] = [];
  for (const b of blocks) {
    const id = markerIdOfParagraph(b);
    if (id) {
      const ref = refById.get(id);
      const bytes = ref ? fetched.get(ref.id) : undefined;
      if (ref && bytes) {
        const img: ImageBlock = {
          type: "image",
          src: ref.src,
          alt: ref.alt,
          bytesB64: bytes.bytesB64,
          mime: bytes.mime,
        };
        out.push(img);
      } else if (ref) {
        // Fetch failed → keep the alt text so context isn't lost.
        out.push({
          type: "paragraph",
          children: [
            { type: "italic", children: [{ type: "text", value: `[Image: ${ref.alt || "(no alt)"}]` }] },
          ],
        });
      }
      continue;
    }
    out.push(b);
  }
  return out;
}

function markerIdOfParagraph(b: Block): string | null {
  if (b.type !== "paragraph") return null;
  let flat = "";
  for (const n of b.children) {
    if (n.type === "text") flat += n.value;
    else if (n.type === "code") flat += n.value;
    else if (n.type === "bold" || n.type === "italic" || n.type === "strike" || n.type === "link") {
      // Cheap nested flatten — the marker has no markdown-significant chars so
      // it shouldn't be split, but defense in depth.
      flat += flattenInlineChildren(n.children);
    }
  }
  flat = flat.trim();
  if (!flat.startsWith(IMG_PLACEHOLDER_PREFIX) || !flat.endsWith(IMG_PLACEHOLDER_SUFFIX)) return null;
  return flat.slice(IMG_PLACEHOLDER_PREFIX.length, flat.length - IMG_PLACEHOLDER_SUFFIX.length);
}

function flattenInlineChildren(children: import("../ast/types").Inline[]): string {
  let out = "";
  for (const c of children) {
    if (c.type === "text") out += c.value;
    else if (c.type === "code") out += c.value;
    else if (c.type === "bold" || c.type === "italic" || c.type === "strike" || c.type === "link") {
      out += flattenInlineChildren(c.children);
    }
  }
  return out;
}

// --- Public entry -----------------------------------------------------------

export async function buildConversation(): Promise<Conversation> {
  const id = getConversationIdFromUrl();
  if (!id) {
    throw new Error(
      "Not viewing a specific chat. Open a Gemini conversation first (URL must include /app/<id>)."
    );
  }

  // Try API first.
  emitProgress("fetch", 0, 1);
  const apiData = await fetchConversationViaApi(id);

  let messages: Message[] = [];
  let title = "Gemini conversation";
  let createdAt: string | undefined;

  if (apiData) {
    messages = walkApiResponse(apiData);
    if (messages.length === 0) {
      // API responded but we couldn't parse the shape — degrade to DOM.
      console.warn("[Lossless] Gemini API response empty, falling back to DOM");
    }
  }
  if (messages.length === 0) {
    // DOM fallback.
    emitProgress("walk", 0, 1);
    const dom = scrapeDom();
    if (dom.length === 0) {
      throw new Error(
        "Couldn't find any messages on this Gemini page. Make sure a conversation is loaded and try again."
      );
    }

    // Kick off image fetches in parallel across all messages — each blob: URL
    // is a network/disk hit, no reason to serialize. The placeholder markers
    // in the markdown identify where each image lands once fetched.
    const imageFetches = new Map<string, Promise<{ bytesB64: string; mime?: string } | null>>();
    for (const m of dom) {
      for (const ref of m.images) {
        if (!imageFetches.has(ref.id)) {
          imageFetches.set(ref.id, fetchImageBytes(ref.src));
        }
      }
    }

    const total = dom.length;
    for (let i = 0; i < dom.length; i++) {
      const m = dom[i];
      const heavy = m.markdown.length > 30_000;
      const tStart = performance.now();
      console.log(`[Lossless] gemini msg ${i + 1}/${total} role=${m.role} mdLen=${m.markdown.length} images=${m.images.length}${heavy ? " HEAVY" : ""}`);
      emitProgress(
        "walk",
        i,
        total,
        heavy ? `Reading messages: ${i + 1} of ${total} (large message)` : undefined,
      );
      await new Promise<void>(resolve => setTimeout(resolve, 0));

      const tParseStart = performance.now();
      // Log entry so we know parseMarkdown started even if it hangs.
      console.log(`[Lossless]   parseMarkdown START for msg ${i + 1}/${total}, mdLen=${m.markdown.length}`);
      // Dump the FIRST 2000 chars of the input so we can inspect pathological
      // patterns without flooding the console with a 50 KB string.
      if (m.markdown.length > 5000) {
        console.log(`[Lossless]   markdown preview (first 2KB):`, m.markdown.slice(0, 2000));
      }
      const parsedBlocks = parseMarkdown(m.markdown);
      const parseMs = Math.round(performance.now() - tParseStart);
      console.log(`[Lossless]   parseMarkdown DONE for msg ${i + 1}/${total} in ${parseMs}ms, ${parsedBlocks.length} blocks`);

      let blocks = parsedBlocks;
      if (m.images.length > 0) {
        const tFetchStart = performance.now();
        const fetched = new Map<string, { bytesB64: string; mime?: string }>();
        // Use Promise.race with a per-image timeout so a hung blob fetch
        // can't stall the export indefinitely.
        for (const ref of m.images) {
          const r = await Promise.race([
            imageFetches.get(ref.id) ?? Promise.resolve(null),
            new Promise<null>(resolve => setTimeout(() => {
              console.warn(`[Lossless]   image fetch ${ref.src.slice(0, 60)}… timed out after 10s`);
              resolve(null);
            }, 10_000)),
          ]);
          if (r) fetched.set(ref.id, r);
        }
        blocks = substituteImages(parsedBlocks, m.images, fetched);
        const fetchMs = Math.round(performance.now() - tFetchStart);
        if (fetchMs > 500) {
          console.log(`[Lossless]   image fetches took ${fetchMs}ms`);
        }
      }
      messages.push({
        id: `gemini-${i}`,
        role: m.role,
        createdAt: undefined,
        blocks,
      });
      const totalMs = Math.round(performance.now() - tStart);
      if (totalMs > 1000) {
        console.log(`[Lossless]   msg ${i + 1} total: ${totalMs}ms`);
      }
    }
    emitProgress("walk", total, total);
    console.log("[Lossless] CS: walk loop complete, reading title");
    const docTitle = document.title
      .replace(/\s*[—–-]\s*Google\s+Gemini\s*$/i, "")
      .replace(/\s*[—–-]\s*Gemini\s*$/i, "")
      .trim();
    if (docTitle) title = docTitle;
    console.log(`[Lossless] CS: title="${title}", assembling Conversation`);
  }

  const out = {
    title,
    platform: "gemini" as const,
    createdAt,
    url: location.href,
    messages,
  };
  // Inspect payload size before returning so we know if the port channel
  // is about to choke.
  let bytes = 0;
  try { bytes = JSON.stringify(out).length; } catch (e) {
    console.error("[Lossless] CS: JSON.stringify(conversation) threw:", e);
  }
  const imgBytes = out.messages.reduce((sum, m) => {
    for (const b of m.blocks) {
      if (b.type === "image" && b.bytesB64) sum += b.bytesB64.length;
    }
    return sum;
  }, 0);
  console.log(`[Lossless] CS: built Conversation: ${out.messages.length} msgs, payload=${(bytes / 1024).toFixed(0)} KB (images=${(imgBytes / 1024).toFixed(0)} KB)`);
  return out;
}

// --- Listener ---------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg: { kind?: string }, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;

  // Legacy one-shot path kept as a fallback. The SW now prefers a persistent
  // Port (see onConnect below) because sendMessage has a 30-second timeout
  // that long Gemini chats blow past.
  if (msg?.kind === "ast-request") {
    buildConversation()
      .then(conversation => {
        sendResponse({ kind: "ast-response", ok: true, conversation });
      })
      .catch((err: unknown) => {
        sendResponse({
          kind: "ast-response",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  return false;
});

// Port-based ast-request handler. The SW opens a chrome.tabs.connect()
// channel with name "lossless-ast" and sends a single { kind: "ast-request" }
// message. We do the work (possibly >30s on large chats) and post back the
// AST via the port. Ports have no timeout, so this works for arbitrarily
// long conversations.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "lossless-ast") return;
  console.log("[Lossless] CS: port opened");

  // Also send pings from our side every 20s. MV3 service workers idle out
  // after ~30s without a dispatched event; pinging the port keeps both ends
  // alive even when the SW would otherwise unload during a long walk.
  const pingTimer = setInterval(() => {
    try { port.postMessage({ kind: "pong" }); } catch { /* port closed */ }
  }, 20_000);

  port.onDisconnect.addListener(() => {
    clearInterval(pingTimer);
    console.warn("[Lossless] CS: port disconnected. lastError:", chrome.runtime.lastError?.message);
  });
  port.onMessage.addListener(async msg => {
    // Ignore keepalive pings from the SW.
    if (msg?.kind === "ping") return;
    if (msg?.kind !== "ast-request") return;
    console.log("[Lossless] CS: ast-request received over port");
    const t0 = performance.now();
    try {
      const conversation = await buildConversation();
      const ms = Math.round(performance.now() - t0);
      console.log(`[Lossless] CS: buildConversation done in ${ms}ms, about to postMessage`);
      const tPost = performance.now();
      try {
        port.postMessage({ kind: "ast-response", ok: true, conversation });
        console.log(`[Lossless] CS: postMessage returned in ${Math.round(performance.now() - tPost)}ms`);
      } catch (e) {
        console.error("[Lossless] CS: port.postMessage threw:", e);
      }
    } catch (err) {
      console.error("[Lossless] CS: buildConversation threw:", err);
      try {
        port.postMessage({
          kind: "ast-response",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } catch { /* ignore */ }
    } finally {
      clearInterval(pingTimer);
    }
  });
});
