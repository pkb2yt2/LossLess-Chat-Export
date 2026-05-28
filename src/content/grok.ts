// Grok adapter — runs as a content script on grok.com.
// Reads the conversation ID from the URL, fetches the conversation tree and
// every response body from Grok's own backend (same-origin → user's session
// cookie attaches), then transforms it into the Lossless AST.
//
// Data flow (3 same-origin REST calls):
//   1) GET  /rest/app-chat/conversations_v2/{id}?includeWorkspaces=true&includeTaskResult=true
//        → { conversation: { conversationId, title, createTime, ... } }
//   2) GET  /rest/app-chat/conversations/{id}/response-node
//        → { responseNodes: [{ responseId, sender, parentResponseId? }, ...] }
//      Note: senders are "human" or "ASSISTANT" (uppercase).
//   3) POST /rest/app-chat/conversations/{id}/load-responses
//      body: { responseIds: [string, ...] }
//        → { responses: [{ responseId, message, sender, createTime,
//                          parentResponseId?, steps?, model,
//                          cardAttachmentsJson?, ... }, ...] }
//      The `message` field is plain GFM markdown with KaTeX-style `$…$` /
//      `$$…$$` math — feeds directly into parseMarkdown with no preprocessing.
//
// Images:
//   Generated images live in `cardAttachmentsJson` (array of JSON-encoded card
//   objects). The message text contains `<grok:render card_id="...">` tags
//   that pair with the cards by id. We strip those tags from the markdown,
//   resolve each card to https://assets.grok.com/<image_chunk.imageUrl>,
//   fetch the bytes, and emit ImageBlocks prepended to the message.
//
// Auth model: session cookies (same-origin) only. No bearer token needed.

import { parseMarkdown } from "../lib/markdown-parser";
import type { Block, Conversation, ImageBlock, Message, Role } from "../ast/types";

function emitProgress(
  phase: "auth" | "fetch" | "parse" | "walk",
  completed?: number,
  total?: number,
): void {
  chrome.runtime.sendMessage({ kind: "ast-progress", phase, completed, total })
    .catch(() => { /* ignore */ });
}

// --- Grok API shapes --------------------------------------------------------

interface GrokConversationMeta {
  conversationId: string;
  title?: string;
  createTime?: string;
  modifyTime?: string;
  starred?: boolean;
  systemPromptName?: string;
}

interface GrokConversationV2Response {
  conversation: GrokConversationMeta;
}

interface GrokResponseNode {
  responseId: string;
  sender: "human" | "ASSISTANT" | string;
  parentResponseId?: string;
}

interface GrokResponseNodeListResponse {
  responseNodes: GrokResponseNode[];
  inflightResponses?: unknown[];
}

interface GrokThinkingStep {
  text?: string[];
  tags?: string[];        // e.g. ["header"]
}

interface GrokResponse {
  responseId: string;
  message: string;
  sender: "human" | "ASSISTANT" | string;
  createTime?: string;
  parentResponseId?: string;
  steps?: GrokThinkingStep[];
  model?: string;
  partial?: boolean;
  isControl?: boolean;
  metadata?: Record<string, unknown>;
  // Each entry is a JSON-encoded card object (note: server returns strings,
  // not pre-parsed objects). Used for generated images.
  cardAttachmentsJson?: string[];
  // User-uploaded image attachments. Shape varies across versions; we accept
  // either array of URLs or array of objects with imageUrl/url.
  imageAttachments?: Array<string | { imageUrl?: string; url?: string; fileMimeType?: string }>;
  // Other attachment buckets seen in the API; we don't render them yet but
  // we read the keys to detect populated state.
  fileAttachments?: unknown[];
  generatedImageUrls?: string[];
}

interface GrokImageCardChunk {
  imageUuid?: string;
  imageUrl?: string;       // relative path; absolute = `https://assets.grok.com/{imageUrl}`
  seq?: number;            // chunk ordinal — final chunk has highest seq
  progress?: number;       // 100 = final, lower = in-progress preview
  imagePrompt?: { prompt?: string; modelName?: string };
  resolution?: { width?: number; height?: number };
}

interface GrokImageCard {
  id?: string;
  type?: string;
  cardType?: string;       // "generated_image_card" for AI-generated images
  image_chunk?: GrokImageCardChunk;
}

interface ImageRef {
  url: string;             // absolute URL
  alt: string;             // image prompt for accessibility / fallback
}

interface GrokLoadResponsesResponse {
  responses: GrokResponse[];
}

// --- URL helpers ------------------------------------------------------------

function getConversationIdFromUrl(): string | null {
  // URLs look like: https://grok.com/c/<uuid>?rid=<latest-response-id>
  const m = location.pathname.match(/\/c\/([0-9a-f-]{16,})/i);
  return m ? m[1] : null;
}

function getRidFromUrl(): string | null {
  const m = location.search.match(/[?&]rid=([0-9a-f-]{16,})/i);
  return m ? m[1] : null;
}

// --- API calls --------------------------------------------------------------

async function fetchConversationMeta(id: string): Promise<GrokConversationMeta> {
  emitProgress("auth");
  const url =
    `/rest/app-chat/conversations_v2/${encodeURIComponent(id)}` +
    `?includeWorkspaces=true&includeTaskResult=true`;
  const resp = await fetch(url, {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(
        `Couldn't read Grok session (${resp.status}). Are you logged in?`
      );
    }
    throw new Error(
      `Conversation metadata fetch failed: ${resp.status} ${resp.statusText}`
    );
  }
  const body = (await resp.json()) as GrokConversationV2Response;
  if (!body.conversation) {
    throw new Error("Grok conversation metadata response was empty.");
  }
  return body.conversation;
}

async function fetchResponseNodes(id: string): Promise<GrokResponseNode[]> {
  const url = `/rest/app-chat/conversations/${encodeURIComponent(id)}/response-node`;
  const resp = await fetch(url, {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(
      `Response-node list failed: ${resp.status} ${resp.statusText}`
    );
  }
  const body = (await resp.json()) as GrokResponseNodeListResponse;
  if (!Array.isArray(body.responseNodes)) {
    throw new Error("Grok response-node response had no responseNodes array.");
  }
  return body.responseNodes;
}

// Grok's load-responses endpoint accepts an arbitrary list of IDs, but we
// chunk to keep payloads sane and to emit progress on long chats.
const LOAD_BATCH = 50;

async function fetchResponseBodies(
  convId: string,
  ids: string[],
): Promise<GrokResponse[]> {
  if (ids.length === 0) return [];
  const url = `/rest/app-chat/conversations/${encodeURIComponent(convId)}/load-responses`;
  const out: GrokResponse[] = [];
  let done = 0;
  for (let i = 0; i < ids.length; i += LOAD_BATCH) {
    const batch = ids.slice(i, i + LOAD_BATCH);
    emitProgress("fetch", done, ids.length);
    const resp = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ responseIds: batch }),
    });
    if (!resp.ok) {
      throw new Error(
        `Load-responses failed: ${resp.status} ${resp.statusText}`
      );
    }
    const body = (await resp.json()) as GrokLoadResponsesResponse;
    if (Array.isArray(body.responses)) out.push(...body.responses);
    done += batch.length;
    emitProgress("fetch", done, ids.length);
  }
  return out;
}

// --- Branch traversal -------------------------------------------------------

// Walk from `leafId` backwards via parentResponseId so we follow the active
// branch (most-recently-selected regeneration). Reverse to chronological order.
function flattenActiveBranch(
  nodes: GrokResponseNode[],
  leafId: string | null,
): GrokResponseNode[] {
  const byId = new Map<string, GrokResponseNode>();
  for (const n of nodes) byId.set(n.responseId, n);

  // Pick a leaf: prefer the URL's ?rid=, else the last node whose responseId
  // is not referenced as anyone's parent (i.e. a true leaf), else the last
  // node in array order.
  let cursor: string | undefined;
  if (leafId && byId.has(leafId)) {
    cursor = leafId;
  } else {
    const referenced = new Set<string>();
    for (const n of nodes) if (n.parentResponseId) referenced.add(n.parentResponseId);
    const leaves = nodes.filter(n => !referenced.has(n.responseId));
    cursor = (leaves[leaves.length - 1] ?? nodes[nodes.length - 1])?.responseId;
  }

  const path: GrokResponseNode[] = [];
  const seen = new Set<string>();
  while (cursor && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const node: GrokResponseNode = byId.get(cursor)!;
    path.push(node);
    cursor = node.parentResponseId;
  }
  if (path.length === 0) {
    // No reachable chain — fall back to all nodes in array order so the user
    // still gets something.
    return [...nodes];
  }
  return path.reverse();
}

// --- Image extraction -------------------------------------------------------

const GROK_ASSETS_BASE = "https://assets.grok.com/";

// Build the absolute URL for an image_chunk.imageUrl. The API returns a path
// relative to assets.grok.com; some entries already contain a full URL.
function absolutizeAssetUrl(rel: string): string {
  if (/^https?:\/\//i.test(rel)) return rel;
  return GROK_ASSETS_BASE + rel.replace(/^\/+/, "");
}

// Pull all generated images out of a response. Each card has 1+ image_chunk
// entries representing progressive preview/final states; we keep the chunk
// with the highest progress (final image).
function extractGeneratedImages(r: GrokResponse): ImageRef[] {
  const cards = r.cardAttachmentsJson;
  if (!Array.isArray(cards) || cards.length === 0) return [];
  // Cards with the same `id` represent different chunks of the same image —
  // we pick the highest-progress chunk per card.
  const best = new Map<string, { chunk: GrokImageCardChunk; cardId: string }>();
  for (const raw of cards) {
    if (typeof raw !== "string") continue;
    let card: GrokImageCard;
    try { card = JSON.parse(raw) as GrokImageCard; } catch { continue; }
    if (card.cardType !== "generated_image_card") continue;
    const chunk = card.image_chunk;
    if (!chunk || !chunk.imageUrl) continue;
    const key = card.id ?? chunk.imageUuid ?? chunk.imageUrl;
    const prev = best.get(key);
    const score = (chunk.progress ?? 0) * 1000 + (chunk.seq ?? 0);
    const prevScore = prev ? ((prev.chunk.progress ?? 0) * 1000 + (prev.chunk.seq ?? 0)) : -1;
    if (score > prevScore) best.set(key, { chunk, cardId: key });
  }
  const out: ImageRef[] = [];
  for (const { chunk } of best.values()) {
    if (!chunk.imageUrl) continue;
    out.push({
      url: absolutizeAssetUrl(chunk.imageUrl),
      alt: chunk.imagePrompt?.prompt ?? "Generated image",
    });
  }
  return out;
}

// User-uploaded images: best-effort across observed shapes (array of strings,
// or array of objects with imageUrl/url). We didn't have a populated sample
// at implementation time — if Grok's actual shape differs, the resolver will
// 404 and we fall through with no block.
function extractUploadedImages(r: GrokResponse): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    if (!raw) return;
    const url = absolutizeAssetUrl(raw);
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ url, alt: "" });
  };
  if (Array.isArray(r.imageAttachments)) {
    for (const a of r.imageAttachments) {
      if (typeof a === "string") push(a);
      else if (a && typeof a === "object") {
        if (typeof a.imageUrl === "string") push(a.imageUrl);
        else if (typeof a.url === "string") push(a.url);
      }
    }
  }
  if (Array.isArray(r.generatedImageUrls)) {
    for (const s of r.generatedImageUrls) if (typeof s === "string") push(s);
  }
  return out;
}

// Strip the `<grok:render ...>...</grok:render>` placeholder tags from the
// message text. These reference attached cards by id and aren't user-facing.
function stripRenderTags(md: string): string {
  return md.replace(/<grok:render\b[\s\S]*?<\/grok:render>/g, "").trim();
}

// Fetch raw image bytes and return base64. Grok's assets.grok.com serves
// public CDN content with CORS open for GET, so credentials aren't strictly
// required — we include them anyway to be safe with any auth-gated content.
async function fetchImageBytes(url: string): Promise<{ bytesB64: string; mime?: string } | null> {
  try {
    const resp = await fetch(url, { credentials: "include" });
    if (!resp.ok) {
      console.warn(`[Lossless] Grok fetchImageBytes ${url.slice(0, 80)}… → ${resp.status}`);
      return null;
    }
    const mime = resp.headers.get("content-type") ?? undefined;
    const buf = await resp.arrayBuffer();
    return { bytesB64: arrayBufferToB64(buf), mime };
  } catch (err) {
    console.warn(`[Lossless] Grok fetchImageBytes threw:`, err);
    return null;
  }
}

function arrayBufferToB64(buf: ArrayBuffer): string {
  // Chunked encoding so String.fromCharCode doesn't blow the arg-list limit.
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(bin);
}

async function buildImageBlocks(refs: ImageRef[]): Promise<ImageBlock[]> {
  if (refs.length === 0) return [];
  return Promise.all(refs.map(async ref => {
    const fetched = await fetchImageBytes(ref.url);
    if (!fetched) {
      // Degrade gracefully: keep the URL so renderers can show a placeholder.
      return { type: "image", src: ref.url, alt: ref.alt };
    }
    return {
      type: "image",
      src: ref.url,
      alt: ref.alt,
      bytesB64: fetched.bytesB64,
      mime: fetched.mime,
    };
  }));
}

// --- Content → markdown -----------------------------------------------------

function extractMarkdown(r: GrokResponse): string {
  const parts: string[] = [];
  const body = stripRenderTags(r.message ?? "").trim();
  if (body) parts.push(body);

  // Surface thinking steps as a labeled blockquote, matching how the Claude
  // adapter renders extended-thinking. Skip control-tag headers like
  // ["Thinking about your request"] that carry no real reasoning content.
  if (Array.isArray(r.steps) && r.steps.length > 0) {
    const thinking: string[] = [];
    for (const step of r.steps) {
      const isHeader =
        Array.isArray(step.tags) && step.tags.some(t => t === "header");
      if (isHeader) continue;
      const lines = Array.isArray(step.text)
        ? step.text.filter(t => typeof t === "string" && t.trim()).join("\n")
        : "";
      if (lines.trim()) thinking.push(lines.trim());
    }
    if (thinking.length > 0) {
      const quoted = thinking
        .join("\n\n")
        .split("\n")
        .map(l => "> " + l)
        .join("\n");
      parts.push(`**Thinking**\n${quoted}`);
    }
  }

  return parts.join("\n\n").trim();
}

function normalizeRole(sender: string): Role {
  // Grok uses "human" / "ASSISTANT". Our AST uses "user" / "assistant".
  return sender === "human" ? "user" : "assistant";
}

function shouldInclude(r: GrokResponse): boolean {
  if (r.isControl) return false;
  if (extractMarkdown(r).length > 0) return true;
  // Image-only messages (the entire `message` was a <grok:render> tag) are
  // still user-facing — include them so the picture isn't dropped.
  if (extractGeneratedImages(r).length > 0) return true;
  if (extractUploadedImages(r).length > 0) return true;
  return false;
}

// --- Public entry -----------------------------------------------------------

export async function buildConversation(): Promise<Conversation> {
  const id = getConversationIdFromUrl();
  if (!id) {
    throw new Error(
      "Not viewing a specific chat. Open a Grok conversation first (URL must include /c/...)."
    );
  }
  const rid = getRidFromUrl();

  // Steps 1 + 2 run in parallel: metadata (title) and the response-node tree
  // are independent.
  emitProgress("fetch", 0, 1);
  const [meta, nodes] = await Promise.all([
    fetchConversationMeta(id),
    fetchResponseNodes(id),
  ]);

  const branch = flattenActiveBranch(nodes, rid);
  const idsToLoad = branch.map(n => n.responseId);

  emitProgress("parse", 0, 1);
  const bodies = await fetchResponseBodies(id, idsToLoad);
  const byId = new Map<string, GrokResponse>();
  for (const b of bodies) byId.set(b.responseId, b);
  emitProgress("parse", 1, 1);

  // Filter + walk. Mirrors Claude/ChatGPT — emit progress and yield to the
  // event loop every few messages so the SW can deliver our pings and the
  // popup can repaint during long chats with heavy math/code parsing.
  const ordered: GrokResponse[] = [];
  for (const n of branch) {
    const r = byId.get(n.responseId);
    if (r && shouldInclude(r)) ordered.push(r);
  }
  const total = ordered.length;

  // Kick off image fetches up-front for every message, in parallel. Each
  // message gets a Promise<ImageBlock[]>; the markdown walk proceeds without
  // blocking on network, then we await each message's image promise right
  // before assembling its blocks. Net effect: image downloads happen during
  // markdown parsing instead of sequentially after it.
  const imageJobs: Promise<ImageBlock[]>[] = ordered.map(r => {
    const refs = [...extractGeneratedImages(r), ...extractUploadedImages(r)];
    if (refs.length > 0) {
      console.log(
        `[Lossless] Grok ${r.responseId.slice(0, 8)} (${r.sender}): ${refs.length} image(s)`,
        refs.map(x => x.url)
      );
    }
    return buildImageBlocks(refs);
  });

  const messages: Message[] = [];
  for (let i = 0; i < ordered.length; i++) {
    emitProgress("walk", i, total);
    const r = ordered[i];
    const md = extractMarkdown(r);
    const textBlocks: Block[] = md ? parseMarkdown(md) : [];
    const imageBlocks = await imageJobs[i];
    messages.push({
      id: r.responseId,
      role: normalizeRole(r.sender),
      createdAt: r.createTime,
      blocks: [...imageBlocks, ...textBlocks],
    });
    if (i % 3 === 2 || i === total - 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  emitProgress("walk", total, total);

  // Pick the most common assistant model across the branch as the "model"
  // attribute. Almost always uniform within a single conversation.
  let model: string | undefined;
  for (const r of ordered) {
    if (r.sender !== "human" && r.model) { model = r.model; break; }
  }

  return {
    title: meta.title || "Grok conversation",
    platform: "grok",
    model,
    createdAt: meta.createTime,
    url: location.href,
    messages,
  };
}

// --- Listeners --------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg: { kind?: string }, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;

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

// Port-based ast-request handler (preferred — no 30-second timeout, keepalive
// pings keep both the SW and content script alive during long walks).
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "lossless-ast") return;
  const pingTimer = setInterval(() => {
    try { port.postMessage({ kind: "pong" }); } catch { /* port closed */ }
  }, 20_000);
  port.onDisconnect.addListener(() => clearInterval(pingTimer));
  port.onMessage.addListener(async msg => {
    if (msg?.kind === "ping") return;
    if (msg?.kind !== "ast-request") return;
    try {
      const conversation = await buildConversation();
      try { port.postMessage({ kind: "ast-response", ok: true, conversation }); } catch { /* ignore */ }
    } catch (err) {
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
