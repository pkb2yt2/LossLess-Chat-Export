// Runtime shape validation for cross-context messages and the AST.
// Acts as defense-in-depth: even if the content script is compromised or
// returns malformed data, the renderers never see un-vetted shapes.

import type { Conversation, Message as AstMessage } from "../ast/types";

export const MAX_MESSAGES_PER_CONVERSATION = 5000;
export const MAX_CHARS_PER_CONVERSATION = 20_000_000; // ~20MB of text
export const MAX_TITLE_LENGTH = 500;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateConversation(value: unknown): Conversation {
  if (!isPlainObject(value)) throw new Error("Invalid AST: not an object.");
  const v = value as Record<string, unknown>;

  if (typeof v.title !== "string") throw new Error("Invalid AST: title.");
  if (v.title.length > MAX_TITLE_LENGTH) throw new Error("Invalid AST: title too long.");

  if (
    v.platform !== "chatgpt" &&
    v.platform !== "claude" &&
    v.platform !== "gemini" &&
    v.platform !== "grok" &&
    v.platform !== "perplexity" &&
    v.platform !== "deepseek"
  ) {
    throw new Error("Invalid AST: unknown platform.");
  }

  if (!Array.isArray(v.messages)) throw new Error("Invalid AST: messages not array.");
  if (v.messages.length > MAX_MESSAGES_PER_CONVERSATION) {
    throw new Error(`Conversation exceeds ${MAX_MESSAGES_PER_CONVERSATION} messages.`);
  }

  let charBudget = 0;
  for (const m of v.messages) {
    if (!isPlainObject(m)) throw new Error("Invalid AST: message not object.");
    const role = (m as Record<string, unknown>).role;
    if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system") {
      throw new Error("Invalid AST: bad message role.");
    }
    const blocks = (m as Record<string, unknown>).blocks;
    if (!Array.isArray(blocks)) throw new Error("Invalid AST: message.blocks not array.");
    charBudget += estimateBlocksSize(blocks);
    if (charBudget > MAX_CHARS_PER_CONVERSATION) {
      throw new Error("Conversation too large to export. Try selecting a subset.");
    }
  }
  return value as Conversation;
}

function estimateBlocksSize(blocks: unknown[]): number {
  // Rough char-count budget to bound memory.
  return JSON.stringify(blocks).length;
}

export function sanitizeFilename(name: string): string {
  // Strip control chars and shell metacharacters; collapse runs; ensure
  // non-empty and bounded length.
  let s = name
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_")
    .replace(/[._\s]+$/g, "") // strip trailing dots/spaces (Windows)
    .replace(/^\.+/, "")
    .replace(/_{2,}/g, "_")
    .trim();
  // Reject Windows reserved device names regardless of extension
  const reserved = /^(CON|PRN|AUX|NUL|COM\d|LPT\d)$/i;
  if (reserved.test(s)) s = "_" + s;
  if (s.length === 0) s = "chat";
  return s.slice(0, 200);
}

const ALLOWED_MIME = new Set([
  "text/markdown",
  "text/plain",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

export function assertAllowedMime(mime: string): void {
  if (!ALLOWED_MIME.has(mime)) {
    throw new Error(`Refusing to download unknown mime type: ${mime}`);
  }
}

export function assertExportRequest(value: unknown): value is import("./messages").ExportRequest {
  if (!isPlainObject(value)) return false;
  if (value.kind !== "export-request") return false;
  const f = value.format;
  if (f !== "markdown" && f !== "docx" && f !== "pdf") return false;
  return true;
}
