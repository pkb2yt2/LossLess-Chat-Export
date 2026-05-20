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
  languages?: string[];
  jobId: string;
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

function makeProgressEmitter(jobId: string): ProgressCallback {
  // Cap the emit rate so we never flood the SW message queue.
  let lastSent = 0;
  let lastSendTime = 0;
  return (completedUnits: number) => {
    const now = Date.now();
    if (completedUnits - lastSent < 0.5 && now - lastSendTime < 80) return;
    lastSent = completedUnits;
    lastSendTime = now;
    chrome.runtime
      .sendMessage({ kind: "offscreen-progress", jobId, completedUnits })
      .catch(() => { /* ignore — SW may be busy */ });
  };
}

async function buildBytes(req: OffscreenRenderRequest): Promise<{ bytes: Uint8Array; mime: string }> {
  const onProgress = makeProgressEmitter(req.jobId);
  switch (req.format) {
    case "markdown": {
      const md = renderMarkdown(req.conversation);
      onProgress(req.totalUnits);
      return { bytes: new TextEncoder().encode(md), mime: "text/markdown" };
    }
    case "docx": {
      const { renderDocx } = await import("../renderers/docx");
      const bytes = await renderDocx(req.conversation, {
        onProgress,
        totalUnits: req.totalUnits,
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
        totalUnits: req.totalUnits,
        languages: req.languages,
      });
      return { bytes, mime: "application/pdf" };
    }
  }
}

async function handle(req: OffscreenRenderRequest): Promise<RenderResponseOk | RenderResponseErr> {
  try {
    const { bytes, mime } = await buildBytes(req);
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
    return {
      kind: "offscreen-render-response",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

chrome.runtime.onMessage.addListener(
  (msg: OffscreenRenderRequest | RevokeRequest, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (msg?.kind === "offscreen-render") {
      handle(msg).then(sendResponse);
      return true;
    }
    if (msg?.kind === "offscreen-revoke") {
      try { URL.revokeObjectURL(msg.blobUrl); } catch { /* ignore */ }
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }
);
