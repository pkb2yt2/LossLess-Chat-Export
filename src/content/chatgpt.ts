// ChatGPT adapter — runs as a content script on chatgpt.com / chat.openai.com.
// Reads the conversation ID from the URL, fetches the full conversation JSON
// from ChatGPT's own backend (same-origin → user's session cookie attaches),
// then transforms it into the Lossless AST.
//
// Why fetch the JSON instead of scraping DOM:
//   • Virtualized scroll → DOM only contains visible messages
//   • Branches, regenerations, edits → not visible in DOM
//   • DOM selectors change frequently → API is the source of truth
//   • Code/math/tables come back as raw markdown → no rendering lossage

import { parseMarkdown } from "../lib/markdown-parser";
import type {
  AstRequest,
  AstResponse,
  AstError,
} from "../lib/messages";
import type { Block, Conversation, ImageBlock, Message, Role } from "../ast/types";

// Fire-and-forget progress ping to the SW so the popup's "Reading conversation…"
// bar moves during a long fetch. Failures are silent — progress is cosmetic.
function emitProgress(
  phase: "auth" | "fetch" | "parse" | "walk",
  completed?: number,
  total?: number,
): void {
  chrome.runtime.sendMessage({ kind: "ast-progress", phase, completed, total })
    .catch(() => { /* ignore */ });
}

interface ChatGPTAuthor {
  role: "user" | "assistant" | "system" | "tool";
  name?: string | null;
}

interface ChatGPTImagePart {
  content_type: "image_asset_pointer" | string;
  asset_pointer?: string;       // e.g. "file-service://file-abc123" or "sediment://file-..."
  width?: number;
  height?: number;
  size_bytes?: number;
}

interface ChatGPTContent {
  content_type: string;
  parts?: Array<string | { content_type?: string; text?: string; asset_pointer?: string; [k: string]: unknown }>;
  text?: string;
  result?: string;
}

interface AssetRef {
  fileId: string;     // bare file id, e.g. "file-abc123"
  pointer: string;    // original asset_pointer for de-dup
}

interface ChatGPTAttachment {
  id?: string;          // bare "file-..." id used by image generation results
  asset_pointer?: string;
  name?: string;
  mime_type?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  size?: number;
  url?: string;         // direct URL form (rare but seen)
  // image-gen tool may surface results under different keys
  file_id?: string;
  fileId?: string;
}

interface ChatGPTMessageNode {
  id: string;
  message: {
    id: string;
    author: ChatGPTAuthor;
    create_time: number | null;
    content: ChatGPTContent;
    status?: string;
    // "all" → user-visible. Otherwise a tool name like "dalle.text2im",
    // "python", "browser" → internal call, should not appear in export.
    recipient?: string;
    metadata?: {
      model_slug?: string;
      is_visually_hidden_from_conversation?: boolean;
      attachments?: ChatGPTAttachment[];
      image_results?: ChatGPTAttachment[];
      generated_image_files?: ChatGPTAttachment[];
      [k: string]: unknown;
    };
  } | null;
  parent: string | null;
  children: string[];
}

interface ChatGPTConversationResponse {
  title: string;
  create_time: number;
  current_node: string;
  mapping: Record<string, ChatGPTMessageNode>;
  model_slug?: string;
}

function getConversationIdFromUrl(): string | null {
  // URLs look like: https://chatgpt.com/c/abc123-def456-...
  const m = location.pathname.match(/\/c\/([0-9a-fA-F-]{16,})/);
  return m ? m[1] : null;
}

interface SessionResponse {
  accessToken?: string;
  user?: { id?: string };
  expires?: string;
}

// Cache the access token for the duration of the page; it's good for ~1 hour.
let cachedToken: string | null = null;

async function getAccessToken(): Promise<string> {
  if (cachedToken) return cachedToken;
  emitProgress("auth");
  const sessionResp = await fetch("/api/auth/session", {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!sessionResp.ok) {
    throw new Error(
      `Couldn't read ChatGPT session (${sessionResp.status}). Are you logged in?`
    );
  }
  const session = (await sessionResp.json()) as SessionResponse;
  if (!session.accessToken) {
    throw new Error("ChatGPT session has no access token. Try refreshing the page.");
  }
  cachedToken = session.accessToken;
  return cachedToken;
}

async function fetchConversation(id: string): Promise<ChatGPTConversationResponse> {
  // First try the cookie-only path (cheap), then fall back to Bearer-token auth.
  emitProgress("fetch", 0, 1);
  const url = `/backend-api/conversation/${id}`;
  const tryFetch = async (withAuth: boolean): Promise<Response> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (withAuth) {
      headers["authorization"] = `Bearer ${await getAccessToken()}`;
    }
    return fetch(url, { credentials: "include", headers });
  };

  let resp = await tryFetch(false);
  if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
    // 404 here often means "the unauthenticated request was rejected before
    // the conversation lookup happened" — retry with the Bearer token.
    resp = await tryFetch(true);
  }
  if (!resp.ok) {
    let detail = "";
    try {
      const body = await resp.text();
      detail = body ? ` — ${body.slice(0, 200)}` : "";
    } catch { /* ignore */ }
    throw new Error(
      `Conversation fetch failed: ${resp.status} ${resp.statusText}${detail}`
    );
  }
  // Stream the body so we can tick progress as bytes arrive. Long ChatGPT
  // chats are multi-MB and resp.json() blocks the UI for seconds.
  const body = await readBodyStreamed(resp);
  emitProgress("parse", 0, 1);
  const parsed = JSON.parse(body) as ChatGPTConversationResponse;
  emitProgress("parse", 1, 1);
  return parsed;
}

async function readBodyStreamed(resp: Response): Promise<string> {
  if (!resp.body) {
    const text = await resp.text();
    emitProgress("fetch", 1, 1);
    return text;
  }
  const total = Number(resp.headers.get("content-length") ?? 0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let lastTick = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      if (received - lastTick > 30_000) {
        if (total > 0) {
          emitProgress("fetch", received, total);
        } else {
          // No content-length — synthesize 0→1 progression. 1 MB ≈ 50%.
          const f = 1 - 1 / (1 + received / 1_000_000);
          emitProgress("fetch", Math.floor(f * 1000), 1000);
        }
        lastTick = received;
      }
    }
  }
  emitProgress("fetch", 1, 1);
  const buf = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
  return new TextDecoder("utf-8").decode(buf);
}

// Walk the message tree from root → current_node along the active branch,
// skipping system/hidden nodes.
function flattenActiveBranch(data: ChatGPTConversationResponse): ChatGPTMessageNode[] {
  const path: ChatGPTMessageNode[] = [];
  let cursor: string | null = data.current_node;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const node = data.mapping[cursor];
    if (!node) break;
    path.push(node);
    cursor = node.parent;
  }
  path.reverse();
  return path;
}

function extractTextFromContent(content: ChatGPTContent): string {
  if (content.content_type === "text" && content.parts) {
    return content.parts
      .map(p => (typeof p === "string" ? p : (p.text ?? "")))
      .join("\n\n");
  }
  if (content.content_type === "multimodal_text" && content.parts) {
    // Mix of strings and image-asset objects. Text-only here; image parts are
    // collected separately by extractImageRefs and rendered as ImageBlocks.
    return content.parts
      .map(p => {
        if (typeof p === "string") return p;
        if (typeof p === "object" && p && "text" in p && typeof p.text === "string") {
          return p.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n\n");
  }
  if (content.content_type === "code" && typeof content.text === "string") {
    return "```\n" + content.text + "\n```";
  }
  if (typeof content.text === "string") return content.text;
  if (typeof content.result === "string") return content.result;
  return "";
}

// Pull asset pointers out of a message. Image refs can appear in many shapes:
//   • content.parts contains { content_type: "image_asset_pointer", asset_pointer: "file-service://file-XYZ" }
//     (or schemes "sediment://", "sediment_file://")
//   • metadata.attachments[].{id|file_id|asset_pointer} for user-uploaded images
//   • metadata.image_results[] / metadata.generated_image_files[] for tool output
//   • content.parts may be a raw "image_asset_pointer" string in older formats
// We harvest from every site, de-duplicate by file id, and let the resolver
// turn each into a signed URL.
function extractImageRefs(node: ChatGPTMessageNode): AssetRef[] {
  const m = node.message;
  if (!m) return [];
  const out = new Map<string, AssetRef>(); // keyed by fileId

  const push = (pointer: string): void => {
    const fileId = pointer.replace(/^[a-z_-]+:\/\//, "").trim();
    if (!fileId.startsWith("file-") && !fileId.startsWith("file_")) return;
    if (!out.has(fileId)) out.set(fileId, { fileId, pointer });
  };

  // 1) content.parts
  const parts = m.content?.parts ?? [];
  for (const p of parts) {
    if (typeof p === "string") continue;
    if (!p || typeof p !== "object") continue;
    if (p.content_type === "image_asset_pointer" && typeof p.asset_pointer === "string") {
      push(p.asset_pointer);
    }
    // Some image-gen replies wrap the pointer under .metadata of the part.
    const pmeta = (p as { metadata?: { sanitized_value?: unknown } }).metadata;
    if (pmeta && typeof pmeta === "object") {
      const sv = (pmeta as Record<string, unknown>).sanitized_value;
      if (typeof sv === "string" && sv.includes("://file-")) push(sv);
    }
  }

  // 2) message.metadata.attachments / image_results / generated_image_files
  const meta = m.metadata ?? {};
  const buckets: ChatGPTAttachment[][] = [
    meta.attachments ?? [],
    meta.image_results ?? [],
    meta.generated_image_files ?? [],
  ];
  for (const list of buckets) {
    for (const a of list) {
      if (!a || typeof a !== "object") continue;
      // image-gen attachments are typed; non-image attachments (audio, pdf)
      // also appear here. Heuristic: only treat as image when mime starts
      // with image/ OR the id is in a file-/sediment-style pointer that
      // looks like image gen output. We bias towards including; the
      // resolver will get a 404 and we degrade gracefully.
      const mime = (a.mime_type || a.mimeType || "").toLowerCase();
      const looksImage = mime.startsWith("image/") || !mime; // unknown → try
      if (!looksImage) continue;
      if (typeof a.asset_pointer === "string" && a.asset_pointer) {
        push(a.asset_pointer);
      } else if (typeof a.id === "string" && a.id.startsWith("file-")) {
        push(a.id);
      } else if (typeof a.file_id === "string" && a.file_id.startsWith("file-")) {
        push(a.file_id);
      } else if (typeof a.fileId === "string" && a.fileId.startsWith("file-")) {
        push(a.fileId);
      }
    }
  }

  return Array.from(out.values());
}

// Resolve a file id to a downloadable URL via ChatGPT's files API. The endpoint
// returns { download_url: string, ... } with a short-lived signed URL.
interface ChatGPTFileDownloadResponse {
  download_url?: string;
  status?: string;
  metadata?: { mime_type?: string };
  mime_type?: string;
}

async function resolveAssetUrl(fileId: string): Promise<{ url: string; mime?: string } | null> {
  // Two endpoint shapes seen across ChatGPT account types / regions:
  //   /backend-api/files/{id}/download  (older, returns { download_url })
  //   /backend-api/files/{id}           (newer, returns { download_url } too)
  // We try the explicit /download form first, then fall back.
  const endpoints = [
    `/backend-api/files/${encodeURIComponent(fileId)}/download`,
    `/backend-api/files/${encodeURIComponent(fileId)}`,
  ];
  const tryFetch = async (url: string, withAuth: boolean): Promise<Response> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (withAuth) {
      headers["authorization"] = `Bearer ${await getAccessToken()}`;
    }
    return fetch(url, { credentials: "include", headers });
  };
  for (const endpoint of endpoints) {
    let resp: Response;
    try {
      resp = await tryFetch(endpoint, false);
      if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
        resp = await tryFetch(endpoint, true);
      }
    } catch (err) {
      console.warn(`[Lossless] resolveAssetUrl ${fileId} threw on ${endpoint}:`, err);
      continue;
    }
    if (!resp.ok) {
      console.warn(`[Lossless] resolveAssetUrl ${fileId} ${endpoint} → ${resp.status}`);
      continue;
    }
    const body = (await resp.json()) as ChatGPTFileDownloadResponse;
    if (!body.download_url) {
      console.warn(`[Lossless] resolveAssetUrl ${fileId} ${endpoint} → no download_url; body keys:`, Object.keys(body));
      continue;
    }
    const mime = body.metadata?.mime_type ?? body.mime_type;
    console.log(`[Lossless] resolveAssetUrl ${fileId} OK via ${endpoint}, mime=${mime ?? "?"}`);
    return { url: body.download_url, mime };
  }
  return null;
}

// Fetch the actual image bytes from a signed URL. The signed URL is usually
// served from oaiusercontent.com / files.oaiusercontent.com — not same-origin
// with chatgpt.com, but it's CORS-permissive for GET. We return base64 instead
// of Uint8Array because the AST travels over chrome.runtime.sendMessage, which
// JSON-serializes (Uint8Array becomes {0:n,1:n,...} garbage).
async function fetchImageBytes(url: string): Promise<{ bytesB64: string; mime?: string } | null> {
  // Same-origin signed URLs (chatgpt.com/backend-api/estuary/content?…) need
  // the auth cookie. Cross-origin oaiusercontent.com URLs accept cookies
  // harmlessly. So always include credentials.
  try {
    const resp = await fetch(url, { credentials: "include" });
    if (!resp.ok) {
      console.warn(`[Lossless] fetchImageBytes ${url.slice(0, 80)}… → ${resp.status}`);
      return null;
    }
    const mime = resp.headers.get("content-type") ?? undefined;
    const buf = await resp.arrayBuffer();
    console.log(`[Lossless] fetchImageBytes OK: ${buf.byteLength} bytes, mime=${mime ?? "?"}`);
    return { bytesB64: arrayBufferToB64(buf), mime };
  } catch (err) {
    console.warn(`[Lossless] fetchImageBytes threw:`, err);
    return null;
  }
}

function arrayBufferToB64(buf: ArrayBuffer): string {
  // Walk in 32 KiB chunks to avoid blowing the argument-list limit on
  // String.fromCharCode for large images.
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(bin);
}

// Build ImageBlocks for a single message, resolving + fetching in parallel.
// Failures degrade gracefully: a ref that can't be downloaded becomes a block
// with src = pointer string and no bytes (renderer will show placeholder).
async function buildImageBlocks(refs: AssetRef[]): Promise<ImageBlock[]> {
  if (refs.length === 0) return [];
  const blocks: ImageBlock[] = await Promise.all(
    refs.map(async ref => {
      const resolved = await resolveAssetUrl(ref.fileId);
      if (!resolved) {
        return { type: "image", src: ref.pointer, alt: "" };
      }
      const fetched = await fetchImageBytes(resolved.url);
      if (!fetched) {
        return { type: "image", src: resolved.url, alt: "", mime: resolved.mime };
      }
      return {
        type: "image",
        src: resolved.url,
        alt: "",
        bytesB64: fetched.bytesB64,
        mime: fetched.mime ?? resolved.mime,
      };
    })
  );
  return blocks;
}

function shouldIncludeMessage(node: ChatGPTMessageNode): boolean {
  const m = node.message;
  if (!m) return false;
  if (m.metadata?.is_visually_hidden_from_conversation) return false;
  // Skip empty system messages, but allow tool messages with content.
  const role = m.author.role;
  if (role === "system") return false;
  // Hide internal tool-call messages. ChatGPT marks tool-call assistant
  // messages with recipient = "<tool-name>" (e.g. "dalle.text2im", "python")
  // and stores the JSON payload as content.text — exporting that is noise.
  // recipient = "all" or undefined ⇒ user-visible.
  if (role === "assistant" && m.recipient && m.recipient !== "all") return false;
  // Tool messages with recipient !== "all" are internal scaffolding too
  // (e.g. "Make sure to include filecite..." chain-of-thought hints).
  if (role === "tool" && m.recipient && m.recipient !== "all") return false;
  const text = extractTextFromContent(m.content).trim();
  if (text) return true;
  // Image-only messages (e.g. image-gen tool output with no caption) are kept.
  if (extractImageRefs(node).length > 0) return true;
  return false;
}

function normalizeRole(role: ChatGPTAuthor["role"]): Role {
  return role;
}

export async function buildConversation(): Promise<Conversation> {
  const id = getConversationIdFromUrl();
  if (!id) {
    throw new Error(
      "Not viewing a specific chat. Open a ChatGPT conversation first (URL must include /c/...)."
    );
  }
  const data = await fetchConversation(id);
  const branch = flattenActiveBranch(data);

  // Walk-phase: parseMarkdown can take ms per heavy assistant reply on a
  // 100+ page chat. Yield to the event loop so progress messages flow and
  // the UI doesn't appear frozen.
  const filtered = branch.filter(shouldIncludeMessage);
  const total = filtered.length;

  // Kick off image fetches up-front, in parallel across all messages. Each
  // message gets a Promise<ImageBlock[]> that resolves once its assets are
  // downloaded. Walking + markdown parsing then proceeds without blocking on
  // network; we await each message's images right before assembling its
  // blocks. Net effect: the slowest single asset download caps wall time,
  // not the sum.
  const imageJobs: Promise<ImageBlock[]>[] = filtered.map(node => {
    const refs = extractImageRefs(node);
    if (refs.length > 0) {
      console.log(
        `[Lossless] msg ${node.message!.id.slice(0, 8)} (${node.message!.author.role}): ` +
        `found ${refs.length} image ref(s):`,
        refs.map(r => r.pointer)
      );
    }
    return buildImageBlocks(refs);
  });

  const messages: Message[] = [];
  for (let i = 0; i < filtered.length; i++) {
    emitProgress("walk", i, total);
    const node = filtered[i];
    const m = node.message!;
    const md = extractTextFromContent(m.content);
    const textBlocks: Block[] = md ? parseMarkdown(md) : [];
    const imageBlocks = await imageJobs[i];
    messages.push({
      id: m.id,
      role: normalizeRole(m.author.role),
      createdAt: m.create_time
        ? new Date(m.create_time * 1000).toISOString()
        : undefined,
      blocks: [...imageBlocks, ...textBlocks],
    });
    if (i % 3 === 2 || i === total - 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  emitProgress("walk", total, total);

  return {
    title: data.title || "ChatGPT conversation",
    platform: "chatgpt",
    model: data.model_slug,
    createdAt: data.create_time
      ? new Date(data.create_time * 1000).toISOString()
      : undefined,
    url: location.href,
    messages,
  };
}

// Listen for AST and raw-JSON requests — only from our own service worker.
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
