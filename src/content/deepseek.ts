// DeepSeek adapter — runs as a content script on chat.deepseek.com.
// Reads the chat session id from the URL, fetches the full conversation JSON
// from DeepSeek's own backend (same-origin → user's session cookie attaches),
// then transforms it into the Lossless AST.
//
// Data flow (1 same-origin REST call):
//   GET /api/v0/chat/history_messages?chat_session_id=<uuid>
//     → { code, msg, data: { biz_code, biz_msg, biz_data: {
//           chat_session: { id, title, current_message_id, inserted_at, ... },
//           chat_messages: [{
//             message_id, parent_id, role: "USER" | "ASSISTANT",
//             model, thinking_enabled, status, inserted_at,
//             fragments: [
//               { type: "REQUEST", content: "user text" } |
//               { type: "RESPONSE", content: "assistant markdown", references } |
//               { type: "SEARCH", queries, results, content: null } |
//               { type: "THINK"|"REASONING", content: "..." }
//             ]
//           }, ...]
//         } } }
//
// Branch traversal: messages form a parent_id tree; chat_session.current_message_id
// names the active leaf. Walk parent_id from leaf to root, reverse for chronology.
//
// Content notes:
//   • Assistant responses are GFM markdown with KaTeX-style math: `$…$` inline
//     and either `$$…$$` or `\[…\]` block — all handled by parseMarkdown.
//   • SEARCH fragments precede the RESPONSE that used them. We surface the
//     web search results as a labeled citation list at the top of the message.
//   • THINK / REASONING fragments (when thinking_enabled) are surfaced as a
//     "Thinking" blockquote section, matching how Claude/Grok extended thinking
//     is rendered.
//
// Auth: DeepSeek does NOT use auth cookies. The web app stores the bearer
// token under `localStorage["userToken"]` (JSON-encoded string — i.e. with
// surrounding quotes) and attaches it as `Authorization: Bearer <token>` on
// every API call. Content scripts share the page's localStorage, so we read
// it directly. Falls back to no-auth fetch if the key is absent so the error
// message tells the user to sign in rather than failing silently.
//
// Images / file attachments: not observed in the sample HAR; if DeepSeek adds
// these later we'll need to extend extractImageRefs alongside REQUEST fragments.

import { parseMarkdown } from "../lib/markdown-parser";
import type { Block, Conversation, Message, Role } from "../ast/types";

function emitProgress(
  phase: "auth" | "fetch" | "parse" | "walk",
  completed?: number,
  total?: number,
): void {
  chrome.runtime.sendMessage({ kind: "ast-progress", phase, completed, total })
    .catch(() => { /* ignore */ });
}

// --- DeepSeek API shapes ----------------------------------------------------

interface DeepSeekSearchQuery {
  query: string;
}

interface DeepSeekSearchResult {
  url: string;
  title?: string;
  snippet?: string;
  site_name?: string;
  cite_index?: number;
  published_at?: number;
  query_indexes?: number[];
}

interface DeepSeekFragment {
  id: number;
  // Observed: REQUEST (user), RESPONSE (assistant), SEARCH (web search step),
  // THINK / REASONING (chain-of-thought when thinking_enabled). We accept any
  // string and dispatch on the known ones; unknown types are ignored.
  type: string;
  status?: string;
  content: string | null;
  queries?: DeepSeekSearchQuery[];
  results?: DeepSeekSearchResult[];
  references?: unknown[];
  stage_id?: number;
}

interface DeepSeekMessage {
  message_id: number;
  parent_id: number | null;
  role: "USER" | "ASSISTANT" | string;
  model?: string;
  thinking_enabled?: boolean;
  status?: string;
  inserted_at?: number;
  fragments: DeepSeekFragment[];
}

interface DeepSeekChatSession {
  id: string;
  title?: string;
  current_message_id?: number;
  inserted_at?: number;
  model_type?: string;
}

interface DeepSeekHistoryResponse {
  code: number;
  msg: string;
  data: {
    biz_code: number;
    biz_msg: string;
    biz_data: {
      chat_session: DeepSeekChatSession;
      chat_messages: DeepSeekMessage[];
    };
  };
}

// --- URL helpers ------------------------------------------------------------

function getChatSessionIdFromUrl(): string | null {
  // URLs look like: https://chat.deepseek.com/a/chat/s/<uuid>
  const m = location.pathname.match(/\/a\/chat\/s\/([0-9a-f-]{16,})/i);
  return m ? m[1] : null;
}

// --- Auth -------------------------------------------------------------------

// DeepSeek stores the bearer token under localStorage["userToken"]. As of
// 2026-05, the entry is JSON of the shape `{"value": "<opaque-token>"}` —
// historically it was a bare JSON-quoted string. We accept both shapes (and a
// raw unquoted string as a last resort) so format drift degrades gracefully.
function readUserToken(): string | null {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem("userToken");
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    // Current shape: {"value": "...", ...metadata}
    if (parsed && typeof parsed === "object") {
      const v = (parsed as Record<string, unknown>).value;
      if (typeof v === "string" && v.length > 0) return v;
      // Defensive: some app builds nest as {token: "..."} — accept that too.
      const t = (parsed as Record<string, unknown>).token;
      if (typeof t === "string" && t.length > 0) return t;
    }
    // Legacy shape: bare JSON string `"abc..."`
    if (typeof parsed === "string" && parsed.length > 0) return parsed;
  } catch { /* fall through */ }
  // Last-ditch: strip surrounding quotes if present.
  const trimmed = raw.replace(/^"(.*)"$/s, "$1");
  return trimmed.length > 0 ? trimmed : null;
}

// --- API call ---------------------------------------------------------------

async function fetchHistory(sessionId: string): Promise<DeepSeekHistoryResponse> {
  emitProgress("auth");
  const token = readUserToken();
  if (!token) {
    throw new Error(
      "Couldn't read DeepSeek session token. Are you logged in to chat.deepseek.com?",
    );
  }
  const url =
    `/api/v0/chat/history_messages?chat_session_id=${encodeURIComponent(sessionId)}`;
  emitProgress("fetch", 0, 1);
  const resp = await fetch(url, {
    credentials: "include",
    headers: {
      accept: "*/*",
      authorization: `Bearer ${token}`,
      // The web app sends these on every API call; some endpoints reject
      // requests missing them with a generic 4xx. Cheap to mirror.
      "x-app-version": "2.0.0",
      "x-client-locale": "en_US",
      "x-client-platform": "web",
      "x-client-version": "2.0.0",
    },
  });
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(
        `Couldn't read DeepSeek session (${resp.status}). Are you logged in?`,
      );
    }
    let detail = "";
    try {
      const body = await resp.text();
      detail = body ? ` — ${body.slice(0, 200)}` : "";
    } catch { /* ignore */ }
    throw new Error(
      `Conversation fetch failed: ${resp.status} ${resp.statusText}${detail}`,
    );
  }
  const body = await readBodyStreamed(resp);
  emitProgress("parse", 0, 1);
  const parsed = JSON.parse(body) as DeepSeekHistoryResponse;
  emitProgress("parse", 1, 1);
  if (parsed.code !== 0) {
    // 40003 = INVALID_TOKEN: token was present but rejected (expired, or the
    // app's auth scheme rotated). Hint at the fix rather than parroting the
    // raw error code.
    if (parsed.code === 40003 || /token/i.test(parsed.msg)) {
      throw new Error(
        "DeepSeek rejected the session token. Try refreshing chat.deepseek.com or signing in again.",
      );
    }
    throw new Error(`DeepSeek API returned code ${parsed.code}: ${parsed.msg || "unknown error"}`);
  }
  if (!parsed.data?.biz_data?.chat_messages) {
    throw new Error("DeepSeek conversation response was empty.");
  }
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

// Walk parent_id chain from current_message_id back to root, reverse for
// chronological order. If current_message_id is missing or unreachable, fall
// back to the message with the highest message_id and walk from there.
function flattenActiveBranch(
  messages: DeepSeekMessage[],
  leafId: number | undefined,
): DeepSeekMessage[] {
  if (messages.length === 0) return [];
  const byId = new Map<number, DeepSeekMessage>();
  for (const m of messages) byId.set(m.message_id, m);

  let cursor: number | null | undefined;
  if (leafId != null && byId.has(leafId)) {
    cursor = leafId;
  } else {
    // True leaf = a message id that isn't referenced as anyone's parent.
    const referenced = new Set<number>();
    for (const m of messages) if (m.parent_id != null) referenced.add(m.parent_id);
    const leaves = messages.filter(m => !referenced.has(m.message_id));
    cursor = (leaves[leaves.length - 1] ?? messages[messages.length - 1]).message_id;
  }

  const path: DeepSeekMessage[] = [];
  const seen = new Set<number>();
  while (cursor != null && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const m: DeepSeekMessage = byId.get(cursor)!;
    path.push(m);
    cursor = m.parent_id;
  }
  if (path.length === 0) return [...messages];
  return path.reverse();
}

// --- Fragment → markdown ----------------------------------------------------

// Build a "Sources" section from a SEARCH fragment's results. We render as a
// numbered list of `[title](url)` so the markdown parser turns each into a
// LinkInline — surviving DOCX/PDF/Markdown export cleanly.
function searchResultsToMarkdown(frag: DeepSeekFragment): string {
  const results = Array.isArray(frag.results) ? frag.results : [];
  if (results.length === 0) return "";
  const lines: string[] = ["**Sources**"];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!r || typeof r.url !== "string") continue;
    const idx = typeof r.cite_index === "number" ? r.cite_index : i + 1;
    const title = (r.title || r.site_name || r.url).replace(/[\r\n]+/g, " ").trim();
    lines.push(`${idx}. [${title}](${r.url})`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

// Walk every SEARCH fragment on a message and build a cite_index → result map
// so the RESPONSE body's `[citation:N]` markers can be rewritten as live
// markdown links. cite_index is 1-based and stable across queries within the
// same response.
function collectCitations(msg: DeepSeekMessage): Map<number, DeepSeekSearchResult> {
  const map = new Map<number, DeepSeekSearchResult>();
  for (const f of msg.fragments) {
    if ((f.type || "").toUpperCase() !== "SEARCH") continue;
    const results = Array.isArray(f.results) ? f.results : [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || typeof r.url !== "string") continue;
      const idx = typeof r.cite_index === "number" ? r.cite_index : i + 1;
      if (!map.has(idx)) map.set(idx, r);
    }
  }
  return map;
}

// Replace inline `[citation:N]` (and `[citation:N][citation:M]` chains) with
// markdown links to the corresponding source. Unknown indices are left as
// `[N]` so the reader still sees the marker but it doesn't ship as the raw
// `[citation:N]` string. Inside table cells the marker becomes a short
// `[N](url)` to keep cell widths sane.
function rewriteCitations(
  md: string,
  citations: Map<number, DeepSeekSearchResult>,
): string {
  if (citations.size === 0) return md;
  // Identify each line as inside-table (pipes + not the separator row) so we
  // can use a more compact link form there. We don't bother tracking fenced
  // code blocks — `[citation:N]` inside a code fence is vanishingly rare and
  // the markdown link form is benign either way.
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes("[citation:")) continue;
    const inTable = line.includes("|");
    lines[i] = line.replace(/\[citation:(\d+)\]/g, (_m, n) => {
      const idx = parseInt(n, 10);
      const r = citations.get(idx);
      if (!r) return `[${idx}]`;
      if (inTable) return `[${idx}](${r.url})`;
      // Body text: short superscript-style number, linked, with a leading
      // space so consecutive citations read as "foo [1] [2]" rather than
      // "foo[1][2]". The DeepSeek source format is "foo[citation:1][citation:2]"
      // so we collapse the no-space adjacency.
      return ` [${idx}](${r.url})`;
    });
  }
  return lines.join("\n");
}

// Build a "Thinking" blockquote from a THINK/REASONING fragment. Mirrors the
// shape used by claude.ts / grok.ts so renderers treat it uniformly.
function thinkingToMarkdown(content: string): string {
  const body = content.trim();
  if (!body) return "";
  const quoted = body.split("\n").map(l => "> " + l).join("\n");
  return `**Thinking**\n${quoted}`;
}

function extractMarkdown(msg: DeepSeekMessage): string {
  const parts: string[] = [];
  const isUser = msg.role === "USER";
  // Pre-collect citations so RESPONSE fragments can rewrite [citation:N]
  // markers regardless of whether the SEARCH fragment was seen first.
  const citations = isUser ? new Map<number, DeepSeekSearchResult>() : collectCitations(msg);

  for (const f of msg.fragments) {
    const type = (f.type || "").toUpperCase();

    if (isUser) {
      // User messages: only REQUEST text. Other fragment types on user
      // messages (none observed) are ignored.
      if (type === "REQUEST" && typeof f.content === "string" && f.content.trim()) {
        parts.push(f.content);
      }
      continue;
    }

    // Assistant fragments.
    if (type === "THINK" || type === "THINKING" || type === "REASONING") {
      if (typeof f.content === "string") {
        const t = thinkingToMarkdown(f.content);
        if (t) parts.push(t);
      }
      continue;
    }
    if (type === "SEARCH") {
      // SEARCH content itself is null; the useful payload is results[].
      const src = searchResultsToMarkdown(f);
      if (src) parts.push(src);
      continue;
    }
    if (type === "RESPONSE" || type === "TEXT" || type === "ANSWER") {
      if (typeof f.content === "string" && f.content.trim()) {
        parts.push(rewriteCitations(f.content, citations));
      }
      continue;
    }
    // Unknown assistant fragment with usable string content — include it
    // rather than silently dropping, so future fragment types degrade
    // gracefully instead of producing empty messages.
    if (typeof f.content === "string" && f.content.trim()) {
      parts.push(rewriteCitations(f.content, citations));
    }
  }

  return parts.join("\n\n").trim();
}

function normalizeRole(role: DeepSeekMessage["role"]): Role {
  return role === "USER" ? "user" : "assistant";
}

function shouldInclude(msg: DeepSeekMessage): boolean {
  // Drop drafts / errors that left no usable content.
  if (msg.status && msg.status !== "FINISHED" && msg.status !== "STOPPED") {
    // Partial answers (status = STREAMING / FAILED / etc.) — still emit if
    // they accumulated some text; the user may want the partial output.
    if (extractMarkdown(msg).length === 0) return false;
  }
  return extractMarkdown(msg).length > 0;
}

// --- Public entry -----------------------------------------------------------

export async function buildConversation(): Promise<Conversation> {
  const sessionId = getChatSessionIdFromUrl();
  if (!sessionId) {
    throw new Error(
      "Not viewing a specific chat. Open a DeepSeek conversation first (URL must include /a/chat/s/...).",
    );
  }
  const data = await fetchHistory(sessionId);
  const session = data.data.biz_data.chat_session;
  const allMessages = data.data.biz_data.chat_messages;
  const branch = flattenActiveBranch(allMessages, session.current_message_id);
  const filtered = branch.filter(shouldInclude);
  const total = filtered.length;

  const messages: Message[] = [];
  for (let i = 0; i < filtered.length; i++) {
    emitProgress("walk", i, total);
    const msg = filtered[i];
    const md = extractMarkdown(msg);
    const blocks: Block[] = md ? parseMarkdown(md) : [];
    messages.push({
      id: String(msg.message_id),
      role: normalizeRole(msg.role),
      createdAt: msg.inserted_at
        ? new Date(msg.inserted_at * 1000).toISOString()
        : undefined,
      blocks,
    });
    if (i % 3 === 2 || i === total - 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  emitProgress("walk", total, total);

  // Pick the most common assistant model across the branch as the "model"
  // attribute. The session-level model_type is a coarse category
  // ("default"/"reasoning") — the per-message `model` is the actual id.
  let model: string | undefined;
  for (const m of filtered) {
    if (m.role === "ASSISTANT" && m.model) { model = m.model; break; }
  }
  if (!model && session.model_type) model = session.model_type;

  return {
    title: session.title || "DeepSeek conversation",
    platform: "deepseek",
    model,
    createdAt: session.inserted_at
      ? new Date(session.inserted_at * 1000).toISOString()
      : undefined,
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
