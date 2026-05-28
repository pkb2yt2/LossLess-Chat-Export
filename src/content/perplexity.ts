// Perplexity adapter — runs as a content script on www.perplexity.ai.
// Reads the thread UUID from /search/{uuid}, fetches the schematized thread
// JSON from Perplexity's own backend (same-origin → user's session cookie
// attaches), then transforms it into the Lossless AST.
//
// Data flow (one same-origin REST call):
//   GET /rest/thread/{uuid}?with_parent_info=true&with_schematized_response=true
//       &limit=N&offset=0&from_first=true
//       &supported_block_use_cases=…&supported_block_use_cases=…&…
//     → {
//         thread_metadata: { title, created_at, ... },
//         entries: [{
//           uuid, query_str,                         // user message
//           blocks: [
//             { intended_usage:"ask_text_0_markdown",  markdown_block:{answer} },  ← assistant text
//             { intended_usage:"web_results",          web_result_block:{web_results:[{name,url,snippet}]} },  ← citations
//             …other block types we ignore (plan, workflow_root, answer_tabs, …)
//           ],
//           sources?, related_queries, mode, search_focus
//         }, ...]
//       }
//
// `?sm=d|i|r` in the page URL is a UI tab toggle (ANSWER / IMAGE / SOURCES) —
// it does NOT change what the API returns. We ignore it.
//
// Inline citation markers `[1][2]` in the answer reference the 1-based index
// of web_results within the SAME entry. We pass the answer markdown through
// to parseMarkdown unchanged (renderers preserve `[N]` text verbatim) and
// append a numbered "Sources" section at the end of each assistant message.
//
// Auth model: session cookies (same-origin) only. No bearer token needed.
// Math: Perplexity emits `\(...\)` inline and `\[...\]` block math — already
// supported by our markdown parser, no preprocessing required.

import { parseMarkdown } from "../lib/markdown-parser";
import type { Conversation, Message, Role } from "../ast/types";

function emitProgress(
  phase: "auth" | "fetch" | "parse" | "walk",
  completed?: number,
  total?: number,
): void {
  chrome.runtime.sendMessage({ kind: "ast-progress", phase, completed, total })
    .catch(() => { /* ignore */ });
}

// --- Perplexity API shapes --------------------------------------------------

interface PPLXMarkdownBlock {
  progress?: string;
  chunks?: string[];
  chunk_starting_offset?: number;
  answer?: string;
  inline_token_annotations?: unknown[];
}

interface PPLXWebResult {
  name?: string;
  snippet?: string;
  timestamp?: string;
  url?: string;
  meta_data?: {
    citation_domain_name?: string;
    images?: string[];
    [k: string]: unknown;
  };
  is_image?: boolean;
  is_attachment?: boolean;
}

interface PPLXWebResultBlock {
  progress?: string;
  web_results?: PPLXWebResult[];
}

// The thread response packs many block shapes into a discriminated array —
// we only care about ask_text_0_markdown (assistant text) and web_results
// (citations). Other usages (plan, workflow_root, answer_tabs, …) are skipped.
interface PPLXBlock {
  intended_usage?: string;
  markdown_block?: PPLXMarkdownBlock;
  web_result_block?: PPLXWebResultBlock;
  // Other block types exist but aren't typed because we don't render them.
  [k: string]: unknown;
}

interface PPLXEntry {
  uuid: string;
  backend_uuid?: string;
  query_str: string;
  blocks: PPLXBlock[];
  mode?: string;
  search_focus?: string;
  search_mode?: string;
  entry_created_datetime?: string;
  updated_datetime?: string;
  display_model?: string;
  user_selected_model?: string;
  related_queries?: string[];
  thread_title?: string;
}

interface PPLXThreadResponse {
  entries: PPLXEntry[];
  has_next_page?: boolean;
  next_cursor?: string | null;
  status?: string;
  thread_metadata?: {
    title?: string;
    created_at?: string;
    thread_status?: string;
  };
}

// --- URL helpers ------------------------------------------------------------

function getThreadIdFromUrl(): string | null {
  // URLs look like: https://www.perplexity.ai/search/<uuid>?sm=<mode>
  // Also handle the older /sh/<slug>/<uuid> shape conservatively.
  const m = location.pathname.match(/\/(?:search|sh)\/(?:[^/]+\/)?([0-9a-f-]{16,})/i);
  return m ? m[1] : null;
}

// --- API call ---------------------------------------------------------------

// Block-use-case flags the page sends. `preserve_latex` is the one we care
// about most — without it, Perplexity may pre-render math to HTML in the
// answer string, breaking our parser. The rest enable inline widgets/images
// /citations and don't hurt to keep on.
const SUPPORTED_BLOCK_USE_CASES = [
  "answer_modes",
  "media_items",
  "knowledge_cards",
  "inline_entity_cards",
  "place_widgets",
  "finance_widgets",
  "prediction_market_widgets",
  "sports_widgets",
  "flight_status_widgets",
  "news_widgets",
  "shopping_widgets",
  "jobs_widgets",
  "search_result_widgets",
  "inline_images",
  "inline_assets",
  "placeholder_cards",
  "diff_blocks",
  "inline_knowledge_cards",
  "entity_group_v2",
  "refinement_filters",
  "canvas_mode",
  "maps_preview",
  "answer_tabs",
  "price_comparison_widgets",
  "preserve_latex",
  "generic_onboarding_widgets",
  "in_context_suggestions",
  "pending_followups",
  "inline_claims",
  "unified_assets",
  "workflow_steps",
  "background_agents",
];

async function fetchThread(threadId: string, limit = 100): Promise<PPLXThreadResponse> {
  emitProgress("auth");
  const params = new URLSearchParams();
  params.set("with_parent_info", "true");
  params.set("with_schematized_response", "true");
  params.set("version", "2.18");
  params.set("source", "default");
  params.set("limit", String(limit));
  params.set("offset", "0");
  params.set("from_first", "true");
  for (const uc of SUPPORTED_BLOCK_USE_CASES) {
    params.append("supported_block_use_cases", uc);
  }
  const url = `/rest/thread/${encodeURIComponent(threadId)}?${params.toString()}`;
  emitProgress("fetch", 0, 1);
  const resp = await fetch(url, {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`Couldn't read Perplexity session (${resp.status}). Are you logged in?`);
    }
    let detail = "";
    try {
      const body = await resp.text();
      detail = body ? ` — ${body.slice(0, 200)}` : "";
    } catch { /* ignore */ }
    throw new Error(
      `Thread fetch failed: ${resp.status} ${resp.statusText}${detail}`
    );
  }
  // Stream the body so we can tick progress as bytes arrive — long threads
  // with 30+ web_results each can be megabytes.
  const body = await readBodyStreamed(resp);
  emitProgress("parse", 0, 1);
  const parsed = JSON.parse(body) as PPLXThreadResponse;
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
          const f = 1 - 1 / (1 + received / 1_000_000);
          emitProgress("fetch", Math.floor(f * 1000), 1000);
        }
        lastTick = received;
      }
    }
  }
  emitProgress("fetch", 1, 1);
  const buf = new Uint8Array(received);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder("utf-8").decode(buf);
}

// --- Content extraction -----------------------------------------------------

function findAnswerMarkdown(entry: PPLXEntry): string {
  // Prefer the schematized block; fall back to the streaming chunks block,
  // then to the raw chunks join, then empty. Different Perplexity modes
  // populate these slightly differently — we want a non-empty answer above
  // all else.
  const candidates: PPLXMarkdownBlock[] = [];
  for (const b of entry.blocks) {
    if (b.markdown_block && b.intended_usage === "ask_text_0_markdown") {
      candidates.unshift(b.markdown_block);   // preferred — push to front
    } else if (b.markdown_block && b.intended_usage === "ask_text") {
      candidates.push(b.markdown_block);      // fallback
    }
  }
  for (const mb of candidates) {
    const a = (mb.answer ?? "").trim();
    if (a) return a;
    if (Array.isArray(mb.chunks) && mb.chunks.length > 0) {
      const joined = mb.chunks.join("").trim();
      if (joined) return joined;
    }
  }
  return "";
}

function findWebResults(entry: PPLXEntry): PPLXWebResult[] {
  for (const b of entry.blocks) {
    if (b.intended_usage === "web_results" && b.web_result_block?.web_results) {
      return b.web_result_block.web_results;
    }
  }
  return [];
}

// Append a numbered Sources section so the inline [N] citation markers in the
// answer text become meaningful in the export. The order matches web_results
// (1-based), which is the same indexing the answer uses.
function buildSourcesSection(results: PPLXWebResult[]): string {
  if (results.length === 0) return "";
  const lines: string[] = ["", "**Sources**", ""];
  results.forEach((r, i) => {
    const title = (r.name ?? r.url ?? "(untitled)").trim();
    const url = (r.url ?? "").trim();
    const n = i + 1;
    if (url) {
      lines.push(`${n}. [${title}](${url})`);
    } else {
      lines.push(`${n}. ${title}`);
    }
  });
  return lines.join("\n");
}

function normalizeRole(role: "user" | "assistant"): Role {
  return role;
}

// --- Public entry -----------------------------------------------------------

export async function buildConversation(): Promise<Conversation> {
  const id = getThreadIdFromUrl();
  if (!id) {
    throw new Error(
      "Not viewing a specific chat. Open a Perplexity thread first (URL must include /search/...)."
    );
  }
  const data = await fetchThread(id);
  const entries = Array.isArray(data.entries) ? data.entries : [];
  // Perplexity returns entries in chronological order when from_first=true.

  // Each entry contributes (potentially) two messages: user query + assistant
  // answer. Empty entries (e.g. a user prompt that produced no answer yet)
  // still get the user message so the export reflects what the user typed.
  type Pair = { entry: PPLXEntry; answer: string; results: PPLXWebResult[] };
  const filtered: Pair[] = [];
  for (const e of entries) {
    const answer = findAnswerMarkdown(e);
    const results = findWebResults(e);
    filtered.push({ entry: e, answer, results });
  }

  const totalMessages = filtered.reduce(
    (acc, p) => acc + (p.entry.query_str ? 1 : 0) + (p.answer ? 1 : 0),
    0,
  );

  const messages: Message[] = [];
  let walked = 0;
  for (const { entry, answer, results } of filtered) {
    if (entry.query_str) {
      emitProgress("walk", walked, totalMessages);
      messages.push({
        id: `${entry.uuid}-q`,
        role: normalizeRole("user"),
        createdAt: entry.entry_created_datetime ?? entry.updated_datetime,
        blocks: parseMarkdown(entry.query_str),
      });
      walked++;
    }
    if (answer) {
      emitProgress("walk", walked, totalMessages);
      const fullMd = answer + buildSourcesSection(results);
      messages.push({
        id: `${entry.uuid}-a`,
        role: normalizeRole("assistant"),
        createdAt: entry.updated_datetime,
        blocks: parseMarkdown(fullMd),
      });
      walked++;
    }
    // Yield every few messages so the SW can deliver our progress messages
    // and the popup can repaint during long threads.
    if (walked % 4 === 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  emitProgress("walk", totalMessages, totalMessages);

  // Pick assistant model — Perplexity records it per-entry as `display_model`
  // (canonical) or `user_selected_model`. Take the first non-empty one seen.
  let model: string | undefined;
  for (const e of entries) {
    if (e.display_model) { model = e.display_model; break; }
    if (e.user_selected_model) { model = e.user_selected_model; break; }
  }

  const meta = data.thread_metadata ?? {};
  const title = (meta.title ?? entries[0]?.thread_title ?? entries[0]?.query_str ?? "Perplexity thread").slice(0, 200);

  return {
    title,
    platform: "perplexity",
    model,
    createdAt: meta.created_at,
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
