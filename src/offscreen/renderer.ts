// Offscreen renderer host. Gives the rendering libraries (docx, pdf-lib,
// temml, mathml2omml, shiki) a window/document to work with. The service
// worker creates the offscreen document, sends an AST + render plan, and
// receives back a Blob URL it can pass to chrome.downloads.
//
// Progress: the renderer reports incremental progress as it processes blocks.
// We forward each progress tick to the SW as an "offscreen-progress" message.

import { renderMarkdown } from "../renderers/markdown";

// Warmup: as soon as the offscreen doc loads, start loading the most-common
// Shiki languages and the Temml engine so the first export doesn't pay full
// cold-start. We deliberately load only a small "seed" set; less-common
// languages are added on demand when the conversation needs them.
const SEED_LANGS = ["javascript", "typescript", "python", "bash", "json"];

// Fire-and-forget warmup so the offscreen doc is responsive even while
// these are loading in the background.
void (async () => {
  try {
    const [{ ensureHighlighter }, temml] = await Promise.all([
      import("../renderers/docx/code"),
      import("temml"),
    ]);
    // Touch the Temml export so its module-level state is initialized.
    void temml.default;
    await ensureHighlighter(SEED_LANGS);
  } catch {
    // Warmup is best-effort; the on-demand path will still work.
  }
})();

interface OffscreenRenderRequest {
  kind: "offscreen-render";
  format: "markdown" | "docx" | "pdf";
  conversation: import("../ast/types").Conversation;
  totalUnits: number;
  totalMessages: number;
  estPages: number;
  languages?: string[];
  jobId: string;
}

// Step delta the renderers emit alongside unit progress. All fields optional;
// the host stamps `kind`/`jobId` and forwards to the SW.
export interface StepDelta {
  messageIndex?: number;
  totalMessages?: number;
  currentRole?: string;
  pageIndex?: number;
  totalPages?: number;
}

interface RenderResponseOk {
  kind: "offscreen-render-response";
  ok: true;
  blobUrl: string;
  mime: string;
  size: number;
}

interface RenderResponseErr {
  kind: "offscreen-render-response";
  ok: false;
  error: string;
}

interface RevokeRequest {
  kind: "offscreen-revoke";
  blobUrl: string;
}

type ProgressCallback = (completedUnits: number) => void;
type StepCallback = (delta: StepDelta) => void;

// Combined emitter: keeps the latest unit count and the latest step state,
// so per-unit and per-step messages can be sent independently without losing
// each other. Per-unit calls are rate-limited; per-step calls always go through.
function makeEmitters(jobId: string): { onProgress: ProgressCallback; onStep: StepCallback } {
  let lastCompleted = 0;
  let lastSent = 0;
  let lastSendTime = 0;
  const onProgress: ProgressCallback = (completedUnits) => {
    lastCompleted = completedUnits;
    const now = Date.now();
    if (completedUnits - lastSent < 0.5 && now - lastSendTime < 80) return;
    lastSent = completedUnits;
    lastSendTime = now;
    chrome.runtime
      .sendMessage({ kind: "offscreen-progress", jobId, completedUnits })
      .catch(() => { /* ignore — SW may be busy */ });
  };
  const onStep: StepCallback = (delta) => {
    chrome.runtime
      .sendMessage({
        kind: "offscreen-progress",
        jobId,
        completedUnits: lastCompleted,
        ...delta,
      })
      .catch(() => { /* ignore */ });
  };
  return { onProgress, onStep };
}

async function buildBytes(req: OffscreenRenderRequest): Promise<{ bytes: Uint8Array; mime: string }> {
  const { onProgress, onStep } = makeEmitters(req.jobId);
  // Adapters ship image payloads as base64 strings (chrome.runtime.sendMessage
  // JSON-serializes, which corrupts Uint8Array). Decode in-place once here
  // so renderers can treat block.bytes as authoritative.
  hydrateImageBytes(req.conversation);
  // Send the initial step state so the popup can show totals immediately,
  // even before the first message is rendered.
  onStep({ totalMessages: req.totalMessages, totalPages: req.estPages });
  switch (req.format) {
    case "markdown": {
      // Markdown is serialized in one pass; emit per-message steps synthetically
      // so the popup still shows "Message X of Y".
      for (let i = 0; i < req.conversation.messages.length; i++) {
        onStep({
          messageIndex: i,
          totalMessages: req.totalMessages,
          currentRole: roleLabel(req.conversation.messages[i].role),
        });
      }
      const md = renderMarkdown(req.conversation);
      onProgress(req.totalUnits);
      return { bytes: new TextEncoder().encode(md), mime: "text/markdown" };
    }
    case "docx": {
      const { renderDocx } = await import("../renderers/docx");
      const bytes = await renderDocx(req.conversation, {
        onProgress,
        onStep,
        totalUnits: req.totalUnits,
        totalMessages: req.totalMessages,
        estPages: req.estPages,
        languages: req.languages,
      });
      return {
        bytes,
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
    }
    case "pdf": {
      const { renderPdf } = await import("../renderers/pdf");
      const bytes = await renderPdf(req.conversation, {
        onProgress,
        onStep,
        totalUnits: req.totalUnits,
        totalMessages: req.totalMessages,
        estPages: req.estPages,
        languages: req.languages,
      });
      return { bytes, mime: "application/pdf" };
    }
  }
}

// Walk every block (recursing into lists/blockquotes) and decode base64 image
// payloads into Uint8Array so the renderers can embed them directly.
function hydrateImageBytes(conv: import("../ast/types").Conversation): void {
  const walk = (blocks: import("../ast/types").Block[]): void => {
    for (const b of blocks) {
      if (b.type === "image" && b.bytesB64 && !b.bytes) {
        try {
          b.bytes = b64ToBytes(b.bytesB64);
        } catch {
          // Bad encoding — leave bytes unset; renderer falls back to placeholder.
        }
        // Drop the now-redundant base64 to save memory.
        delete b.bytesB64;
      } else if (b.type === "list") {
        for (const item of b.items) walk(item.children);
      } else if (b.type === "blockquote") {
        walk(b.children);
      }
    }
  };
  for (const m of conv.messages) walk(m.blocks);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function roleLabel(role: import("../ast/types").Role): string {
  switch (role) {
    case "user": return "User";
    case "assistant": return "Assistant";
    case "tool": return "Tool";
    case "system": return "System";
  }
}

async function handle(req: OffscreenRenderRequest): Promise<RenderResponseOk | RenderResponseErr> {
  const t0 = performance.now();
  console.log(`[Lossless] OFF: handle started, format=${req.format}, ${req.conversation.messages.length} messages, totalUnits=${req.totalUnits}`);
  try {
    const { bytes, mime } = await buildBytes(req);
    console.log(`[Lossless] OFF: buildBytes returned ${bytes.byteLength} bytes (${mime}) in ${Math.round(performance.now() - t0)}ms`);
    const blob = new Blob(
      [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)],
      { type: mime }
    );
    const blobUrl = URL.createObjectURL(blob);
    return {
      kind: "offscreen-render-response",
      ok: true,
      blobUrl,
      mime,
      size: bytes.byteLength,
    };
  } catch (err) {
    console.error(`[Lossless] OFF: handle threw after ${Math.round(performance.now() - t0)}ms:`, err);
    return {
      kind: "offscreen-render-response",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}


chrome.runtime.onMessage.addListener(
  (
    msg: OffscreenRenderRequest | RevokeRequest | { kind?: string },
    sender,
    sendResponse
  ) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (msg && (msg as { kind?: string }).kind === "offscreen-render") {
      handle(msg as OffscreenRenderRequest).then(sendResponse);
      return true;
    }
    if (msg && (msg as { kind?: string }).kind === "offscreen-revoke") {
      try { URL.revokeObjectURL((msg as RevokeRequest).blobUrl); } catch { /* ignore */ }
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }
);
