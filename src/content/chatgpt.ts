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
import type { Conversation, Message, Role } from "../ast/types";

interface ChatGPTAuthor {
  role: "user" | "assistant" | "system" | "tool";
  name?: string | null;
}

interface ChatGPTContent {
  content_type: string;
  parts?: Array<string | { content_type?: string; text?: string; [k: string]: unknown }>;
  text?: string;
  result?: string;
}

interface ChatGPTMessageNode {
  id: string;
  message: {
    id: string;
    author: ChatGPTAuthor;
    create_time: number | null;
    content: ChatGPTContent;
    status?: string;
    metadata?: {
      model_slug?: string;
      is_visually_hidden_from_conversation?: boolean;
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
  return (await resp.json()) as ChatGPTConversationResponse;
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
    // Mix of strings and image-asset objects. We keep the text; images come
    // through separately and we surface them via markdown image syntax if
    // ChatGPT inlines URLs (it usually does for generated images).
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

function shouldIncludeMessage(node: ChatGPTMessageNode): boolean {
  const m = node.message;
  if (!m) return false;
  if (m.metadata?.is_visually_hidden_from_conversation) return false;
  // Skip empty system messages, but allow tool messages with content.
  const role = m.author.role;
  if (role === "system") return false;
  const text = extractTextFromContent(m.content).trim();
  if (!text) return false;
  return true;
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

  const messages: Message[] = branch
    .filter(shouldIncludeMessage)
    .map(node => {
      const m = node.message!;
      const md = extractTextFromContent(m.content);
      return {
        id: m.id,
        role: normalizeRole(m.author.role),
        createdAt: m.create_time
          ? new Date(m.create_time * 1000).toISOString()
          : undefined,
        blocks: parseMarkdown(md),
      };
    });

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

  if (msg?.kind === "raw-json-request") {
    (async () => {
      const id = getConversationIdFromUrl();
      if (!id) throw new Error("Open a ChatGPT conversation first (URL must include /c/...).");
      const data = await fetchConversation(id);
      return { id, data };
    })()
      .then(({ id, data }) => {
        sendResponse({
          kind: "raw-json-response",
          ok: true,
          json: JSON.stringify(data, null, 2),
          conversationId: id,
        });
      })
      .catch((err: unknown) => {
        sendResponse({
          kind: "raw-json-response",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  return false;
});
