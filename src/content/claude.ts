// Claude.ai adapter — runs as a content script on claude.ai.
// Reads the conversation UUID from the URL, fetches the conversation JSON
// from Claude's own backend (same-origin → user's session cookie attaches),
// then transforms it into the Lossless AST.
//
// Why fetch the JSON instead of scraping DOM:
//   • Virtualized scroll → DOM only contains visible messages
//   • Branches, regenerations → not visible in DOM
//   • Code/math/tables come back as raw markdown → no rendering lossage
//   • Extended thinking — captured cleanly as its own block type
//
// Auth model differs from ChatGPT: Claude uses session cookies for the
// /api/* endpoints. We just attach credentials and don't need a bearer.

import { parseMarkdown } from "../lib/markdown-parser";
import type { Conversation, Message, Role } from "../ast/types";

// Fire-and-forget progress ping to the SW so the popup's "Reading conversation…"
// bar moves during a long fetch. Failures are silent — progress is cosmetic.
function emitProgress(
  phase: "auth" | "fetch" | "parse" | "walk",
  completed?: number,
  total?: number,
  label?: string,
): void {
  chrome.runtime.sendMessage({ kind: "ast-progress", phase, completed, total, label })
    .catch(() => { /* ignore */ });
}

// --- Claude API response shapes ---------------------------------------------

interface ClaudeOrg {
  uuid: string;
  name?: string;
}

type ClaudeContentBlock =
  | ClaudeTextBlock
  | ClaudeThinkingBlock
  | ClaudeToolUseBlock
  | ClaudeToolResultBlock;

interface ClaudeTextBlock {
  type: "text";
  text: string;
  citations?: unknown[];
}

interface ClaudeThinkingBlock {
  type: "thinking";
  thinking: string;
  summaries?: Array<{ summary: string }>;
  cut_off?: boolean;
  truncated?: boolean;
}

interface ClaudeToolUseBlock {
  type: "tool_use";
  name?: string;
  input?: unknown;
}

interface ClaudeToolResultBlock {
  type: "tool_result";
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeAttachment {
  file_name?: string;
  file_type?: string;
  extracted_content?: string;
}

interface ClaudeFile {
  file_name?: string;
  file_kind?: string;
}

interface ClaudeChatMessage {
  uuid: string;
  text?: string;
  content: ClaudeContentBlock[];
  sender: "human" | "assistant";
  index: number;
  created_at: string;
  updated_at?: string;
  truncated?: boolean;
  stop_reason?: string;
  attachments?: ClaudeAttachment[];
  files?: ClaudeFile[];
  parent_message_uuid: string;
}

interface ClaudeConversationResponse {
  uuid: string;
  name?: string;
  summary?: string;
  model?: string;
  created_at: string;
  updated_at?: string;
  current_leaf_message_uuid?: string;
  chat_messages: ClaudeChatMessage[];
}

// --- URL + org helpers ------------------------------------------------------

function getConversationIdFromUrl(): string | null {
  // URLs look like: https://claude.ai/chat/<uuid>
  // Also handle /project/<id>/chat/<uuid> if Claude introduces project chats.
  const m = location.pathname.match(/\/chat\/([0-9a-f-]{16,})/i);
  return m ? m[1] : null;
}

let cachedOrgId: string | null = null;

async function getOrgId(): Promise<string> {
  if (cachedOrgId) return cachedOrgId;
  emitProgress("auth");
  const resp = await fetch("/api/organizations", {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(
      `Couldn't list Claude organizations (${resp.status}). Are you logged in?`
    );
  }
  const orgs = (await resp.json()) as ClaudeOrg[];
  if (!Array.isArray(orgs) || orgs.length === 0 || !orgs[0].uuid) {
    throw new Error("No Claude organization found for this account.");
  }
  // If the user has multiple orgs, prefer the one whose ID appears in any
  // previous API call in the page's network history. We can't introspect
  // that cleanly from a content script, so fall back to the first org —
  // which matches Claude's own default behavior.
  cachedOrgId = orgs[0].uuid;
  return cachedOrgId;
}

async function fetchConversation(convId: string): Promise<ClaudeConversationResponse> {
  const orgId = await getOrgId();
  emitProgress("fetch", 0, 1, "Downloading conversation");
  // Match the params Claude's own UI uses so we get the same rendering shape:
  //   tree=True               — include branch metadata
  //   rendering_mode=messages — return chat_messages array (vs raw tree)
  //   render_all_tools=true   — include tool-use/result blocks
  //   consistency=eventual    — allow recent edits to settle
  const url =
    `/api/organizations/${orgId}/chat_conversations/${convId}` +
    `?tree=True&rendering_mode=messages&render_all_tools=true&consistency=eventual`;
  const resp = await fetch(url, {
    credentials: "include",
    headers: { accept: "application/json" },
  });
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
  // Stream the response body so we can tick progress while bytes arrive.
  // For chats with megabytes of history this avoids a 30s static bar.
  const body = await readBodyStreamed(resp);
  emitProgress("parse", 0, 1, "Parsing");
  // Parse may take a couple hundred ms on large bodies; emit one tick to
  // visibly distinguish parse from fetch end.
  const parsed = JSON.parse(body) as ClaudeConversationResponse;
  emitProgress("parse", 1, 1, "Parsing");
  return parsed;
}

async function readBodyStreamed(resp: Response): Promise<string> {
  // Stream the body chunk-by-chunk so we can emit live byte-progress.
  // When the server gives a content-length we get a real percentage; when it
  // doesn't (gzip+chunked is common), we fall back to a logistic ratio so
  // the bar still moves smoothly as bytes arrive.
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
      // Throttle to every ~30 KB so the SW isn't flooded.
      if (received - lastTick > 30_000) {
        if (total > 0) {
          emitProgress("fetch", received, total);
        } else {
          // No content-length — synthesize a smooth 0→1 progression based on
          // bytes received. We assume most chats fit under ~5 MB; map bytes
          // through a logistic so 1 MB ≈ 50%, 5 MB ≈ ~95%.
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

// --- Branch traversal -------------------------------------------------------

// Walk from current_leaf_message_uuid backwards via parent_message_uuid so we
// follow the ACTIVE branch (most-recently-selected regeneration), then
// reverse to chronological order. Same idea as ChatGPT's flattenActiveBranch.
function flattenActiveBranch(data: ClaudeConversationResponse): ClaudeChatMessage[] {
  const byId = new Map<string, ClaudeChatMessage>();
  for (const m of data.chat_messages) byId.set(m.uuid, m);

  const total = data.chat_messages.length;
  const leaf = data.current_leaf_message_uuid;

  if (leaf && byId.has(leaf)) {
    const path: ClaudeChatMessage[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined = leaf;
    let reachedRoot = false;
    while (cursor && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      const node = byId.get(cursor)!;
      path.push(node);
      cursor = node.parent_message_uuid;
      if (!cursor || cursor.startsWith("00000000")) {
        reachedRoot = true;
        break;
      }
    }
    // Trust the leaf walk if it terminated cleanly at the root (cursor became
    // null or the 00000000... sentinel). A walk of N < total messages is still
    // correct when the conversation has branches/regenerations — the missing
    // messages are alternate branches the user didn't choose, and including
    // them would produce duplicate turns in the export.
    if (reachedRoot && path.length > 0) {
      return path.reverse();
    }
    // Walk terminated abnormally (cycle detected, or parent UUID points to a
    // message not in the response). Fall back to chronological order so we
    // don't silently lose the rest of the chat.
    if (typeof console !== "undefined") {
      console.warn(
        `[Lossless] Branch walk terminated early at ${path.length}/${total} messages — ` +
        `parent_message_uuid chain is broken. Falling back to chronological order.`
      );
    }
  }

  // Fallback: every message in chronological order. Loses branch awareness
  // (if there are regenerations we may include both, in either order), but
  // doesn't drop most of the conversation.
  return [...data.chat_messages].sort((a, b) => {
    if (typeof a.index === "number" && typeof b.index === "number") return a.index - b.index;
    return (a.created_at ?? "").localeCompare(b.created_at ?? "");
  });
}


// --- Content → markdown -----------------------------------------------------

function extractMarkdown(msg: ClaudeChatMessage): string {
  // `content` is the authoritative source. The top-level `text` is usually
  // empty on newer messages — but if `content` is missing we fall back to it.
  if (!Array.isArray(msg.content) || msg.content.length === 0) {
    return (msg.text ?? "").trim();
  }

  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text") {
      const text = block.text ?? "";
      if (text.trim()) parts.push(text);
      continue;
    }
    if (block.type === "thinking") {
      const t = (block.thinking ?? "").trim();
      if (!t) continue;
      // Render as a labeled blockquote so it's visually distinct in the export
      // but still searchable text — not hidden.
      const lines = t.split("\n").map(l => "> " + l).join("\n");
      parts.push(`**Thinking**\n${lines}`);
      continue;
    }
    if (block.type === "tool_result") {
      // Tool results are never user-facing — Claude UI shows the eventual
      // assistant reply, not the JSON. Always drop.
      continue;
    }
    if (block.type === "tool_use") {
      // Most tool_use blocks are internal scaffolding (read_me lookups, web
      // fetches, etc.) and Claude's UI hides them entirely. The one exception
      // is visualize:show_widget, where the user sees a rendered chart. We
      // can't actually render the widget here — claude.ai's CSP blocks any
      // iframe-based render of Chart.js / D3, and rendering it inside our
      // own offscreen page also hit blockers (MV3 extension-page CSP
      // propagates to nested blob: iframes). Emit a labeled text placeholder
      // so the export at least acknowledges that a visualization existed.
      const name = block.name ?? "";
      if (name === "visualize:show_widget" || name === "show_widget") {
        const input = (block.input ?? {}) as { title?: unknown };
        const titleRaw = typeof input.title === "string" ? input.title : "";
        const title = titleRaw ? titleRaw.replace(/[_-]+/g, " ").trim() : "visualization";
        parts.push(`*[Visualization: ${title}]*`);
      }
      continue;
    }
    // Unknown block type — emit a marker rather than silently dropping.
    parts.push(`*[unsupported content block: ${(block as { type?: string }).type ?? "unknown"}]*`);
  }

  // Surface attachments as a footnote so file context isn't lost.
  if (msg.attachments && msg.attachments.length > 0) {
    const lines = msg.attachments
      .map(a => `- ${a.file_name ?? "(unnamed)"}${a.file_type ? ` (${a.file_type})` : ""}`)
      .join("\n");
    parts.push(`**Attachments**\n${lines}`);
  }
  if (msg.files && msg.files.length > 0) {
    const lines = msg.files
      .map(f => `- ${f.file_name ?? "(unnamed)"}${f.file_kind ? ` (${f.file_kind})` : ""}`)
      .join("\n");
    parts.push(`**Files**\n${lines}`);
  }

  return parts.join("\n\n").trim();
}

function normalizeRole(sender: ClaudeChatMessage["sender"]): Role {
  // Claude uses "human"/"assistant"; our AST uses "user"/"assistant".
  return sender === "human" ? "user" : "assistant";
}

function shouldIncludeMessage(msg: ClaudeChatMessage): boolean {
  return extractMarkdown(msg).length > 0;
}

// --- Public entry -----------------------------------------------------------

export async function buildConversation(): Promise<Conversation> {
  const id = getConversationIdFromUrl();
  if (!id) {
    throw new Error(
      "Not viewing a specific chat. Open a Claude conversation first (URL must include /chat/...)."
    );
  }
  const data = await fetchConversation(id);
  const branch = flattenActiveBranch(data);

  // Walk-phase progress: each message contributes one tick. parseMarkdown is
  // the slow step on long messages (could be hundreds of ms per heavy
  // assistant reply with lots of math/code). Yield to the event loop after
  // each message so progress messages flow and the UI doesn't appear frozen.
  const filtered = branch.filter(shouldIncludeMessage);
  const total = filtered.length;
  const messages: Message[] = [];
  for (let i = 0; i < filtered.length; i++) {
    const msg = filtered[i];
    // Emit progress BEFORE processing so the popup sees "Reading messages: X
    // of Y" while we're working on X+1, not after.
    emitProgress("walk", i, total);
    messages.push({
      id: msg.uuid,
      role: normalizeRole(msg.sender),
      createdAt: msg.created_at,
      blocks: parseMarkdown(extractMarkdown(msg)),
    });
    // Yield every few messages so the SW can deliver our progress messages
    // and the popup can repaint. A 0ms timeout is enough — it parks us at
    // the end of the macro task queue.
    if (i % 3 === 2 || i === total - 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  emitProgress("walk", total, total);

  return {
    title: data.name || "Claude conversation",
    platform: "claude",
    model: data.model,
    createdAt: data.created_at,
    url: location.href,
    messages,
  };
}

// --- Listener ---------------------------------------------------------------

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
