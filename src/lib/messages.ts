// Cross-context messaging contract between popup, service worker, content scripts, and offscreen doc.

import type { Conversation } from "../ast/types";

export type ExportFormat = "markdown" | "docx" | "pdf" | "raw-json";

export interface OffscreenRenderRequest {
  kind: "offscreen-render";
  format: ExportFormat;
  conversation: Conversation;
  // Total work units the renderer should report progress against.
  totalUnits: number;
  // Total messages — renderers echo this back via `totalMessages` so the SW
  // doesn't have to track it separately.
  totalMessages: number;
  // Pre-render page estimate (used as fallback for DOCX/Markdown).
  estPages: number;
  // Languages found in code blocks (so the renderer can load only what's needed).
  languages?: string[];
  // Job id used to address the streaming progress port back to the SW.
  jobId: string;
}

export interface OffscreenProgress {
  kind: "offscreen-progress";
  jobId: string;
  completedUnits: number;
  // Step indicators — all optional, renderers fill in what they know.
  // `messageIndex` is 0-based; UI shows it as `messageIndex + 1`.
  messageIndex?: number;
  totalMessages?: number;
  currentRole?: string;          // "User" | "Assistant" | "Tool" | "System"
  pageIndex?: number;            // 0-based real page count (PDF only, post-layout)
  totalPages?: number;           // real page count (PDF) or estimate (DOCX/MD)
}

export interface OffscreenRenderResponseOk {
  kind: "offscreen-render-response";
  ok: true;
  blobUrl: string;
  mime: string;
  size: number;
}

export interface OffscreenRevokeRequest {
  kind: "offscreen-revoke";
  blobUrl: string;
}

export interface OffscreenRenderResponseErr {
  kind: "offscreen-render-response";
  ok: false;
  error: string;
}

export type OffscreenRenderResponse = OffscreenRenderResponseOk | OffscreenRenderResponseErr;

// --- Job-progress port protocol ---------------------------------------------
//
// Popup connects to the SW via chrome.runtime.connect({ name: "lossless-job" })
// and receives JobUpdate messages while a job is in flight. On popup open, the
// SW immediately sends the current job snapshot (or an "idle" snapshot).

export type JobStage =
  | "idle"
  | "fetching"   // asking content script for the conversation AST
  | "rendering"  // offscreen building DOCX/PDF/MD bytes
  | "saving"     // chrome.downloads writing the file
  | "done"
  | "error";

export interface JobUpdate {
  kind: "job-update";
  stage: JobStage;
  progress: number;          // 0..1
  etaSeconds?: number;       // estimated seconds remaining (omit if unknown)
  format?: ExportFormat;
  filename?: string;         // final filename (set once known)
  error?: string;            // populated when stage === "error"
  startedAt?: number;        // epoch ms — used by popup for ETA smoothing
  // --- Pre-render summary (set once AST is in hand, before render starts) ----
  summary?: {
    messages: number;
    headings: number;
    estPages: number;        // up-front estimate; refined to real count for PDF
  };
  // --- Per-step status (updated continuously during render) -----------------
  step?: {
    messageIndex?: number;   // 0-based — UI shows messageIndex+1
    totalMessages?: number;
    currentRole?: string;
    pageIndex?: number;      // 0-based — UI shows pageIndex+1
    totalPages?: number;     // real for PDF, estimate for DOCX/Markdown
  };
}

export interface ExportRequest {
  kind: "export-request";
  format: ExportFormat;
}

export interface AstRequest {
  kind: "ast-request";
}

export interface RawJsonRequest {
  kind: "raw-json-request";
}

export interface RawJsonResponse {
  kind: "raw-json-response";
  ok: true;
  json: string; // pretty-printed JSON
  conversationId: string;
}

export interface RawJsonError {
  kind: "raw-json-response";
  ok: false;
  error: string;
}

export interface AstResponse {
  kind: "ast-response";
  ok: true;
  conversation: Conversation;
}

export interface AstError {
  kind: "ast-response";
  ok: false;
  error: string;
}

export interface ExportComplete {
  kind: "export-complete";
  ok: true;
  filename: string;
}

export interface ExportError {
  kind: "export-complete";
  ok: false;
  error: string;
}

export type Message =
  | ExportRequest
  | AstRequest
  | AstResponse
  | AstError
  | ExportComplete
  | ExportError;
