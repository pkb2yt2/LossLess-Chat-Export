// Service worker — the orchestrator. NEVER touches `window`.
//
//   popup       → "export-request"      → SW (just kicks off; SW owns the job)
//   SW          → "ast-request"         → content script
//   content     → conversation JSON     → AST
//   SW          → "offscreen-render"    → offscreen doc
//   offscreen   → renderer              → blob URL
//   SW          → chrome.downloads      → file on disk
//   SW          → JobUpdate ports       → progress to popup(s)
//
// Job lifecycle:
//   • One job at a time. New export-requests while busy are rejected.
//   • Job state lives on the SW so it survives popup close/reopen.
//   • Popups connect on `chrome.runtime.connect({name: "lossless-job"})`.
//     The SW immediately sends the current snapshot, then every transition.
//
// Defense-in-depth:
//   • Sender ID validated on every onMessage and onConnect listener
//   • AST shape + size validated before render
//   • MIME allowlist before download
//   • Filename sanitized

import type {
  AstRequest,
  AstResponse,
  AstError,
  ExportRequest,
  JobStage,
  JobUpdate,
  Message,
  OffscreenProgress,
  OffscreenRenderRequest,
  OffscreenRenderResponse,
} from "../lib/messages";
import type { Conversation } from "../ast/types";
import {
  assertAllowedMime,
  assertExportRequest,
  sanitizeFilename,
  validateConversation,
} from "../lib/validate";
import { languagesInConversation, measureConversation } from "../lib/work-units";

const OFFSCREEN_URL = "src/offscreen/index.html";
const JOB_PORT = "lossless-job";

// --- Job state --------------------------------------------------------------

interface JobState {
  stage: JobStage;
  progress: number;
  format?: ExportRequest["format"];
  filename?: string;
  error?: string;
  startedAt?: number;
}

let job: JobState = { stage: "idle", progress: 0 };
let busy = false;
const ports = new Set<chrome.runtime.Port>();

function snapshot(): JobUpdate {
  return {
    kind: "job-update",
    stage: job.stage,
    progress: job.progress,
    format: job.format,
    filename: job.filename,
    error: job.error,
    startedAt: job.startedAt,
    etaSeconds: computeEta(),
  };
}

function computeEta(): number | undefined {
  if (!job.startedAt) return undefined;
  if (job.stage === "idle" || job.stage === "done" || job.stage === "error") return undefined;
  if (job.progress <= 0.01) return undefined;
  const elapsed = (Date.now() - job.startedAt) / 1000;
  const total = elapsed / job.progress;
  return Math.max(0, Math.ceil(total - elapsed));
}

function setStage(stage: JobStage, progress: number, extra: Partial<JobState> = {}) {
  job = { ...job, stage, progress, ...extra };
  broadcast();
}

function broadcast() {
  const update = snapshot();
  for (const p of ports) {
    try { p.postMessage(update); } catch { /* port may be gone */ }
  }
}

// --- Offscreen doc ----------------------------------------------------------

async function ensureOffscreenDocument(): Promise<void> {
  try {
    const has = await chrome.offscreen.hasDocument?.();
    if (has) return;
  } catch { /* ignore */ }
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
    });
    if (contexts.length > 0) return;
  } catch { /* ignore */ }
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["BLOBS" as chrome.offscreen.Reason, "DOM_PARSER" as chrome.offscreen.Reason],
    justification:
      "Rendering DOCX/PDF requires DOM and Blob APIs not available in service workers.",
  });
}

async function callOffscreenRenderer(
  conv: Conversation,
  format: ExportRequest["format"],
  totalUnits: number,
  languages: string[],
  jobId: string
): Promise<{ blobUrl: string; mime: string; size: number }> {
  await ensureOffscreenDocument();
  const req: OffscreenRenderRequest = {
    kind: "offscreen-render",
    format,
    conversation: conv,
    totalUnits,
    languages,
    jobId,
  };
  const resp = (await chrome.runtime.sendMessage(req)) as OffscreenRenderResponse | undefined;
  if (!resp || resp.kind !== "offscreen-render-response") {
    throw new Error("Offscreen renderer didn't respond.");
  }
  if (!resp.ok) throw new Error(resp.error);
  return { blobUrl: resp.blobUrl, mime: resp.mime, size: resp.size };
}

async function revokeOffscreenBlob(blobUrl: string): Promise<void> {
  try {
    await chrome.runtime.sendMessage({ kind: "offscreen-revoke", blobUrl });
  } catch { /* best effort */ }
}

// --- Tab/AST helpers --------------------------------------------------------

async function getActiveTab(): Promise<chrome.tabs.Tab> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("No active tab.");
  return tab;
}

function isChatGPTUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//.test(url);
}

async function requestAst(tabId: number): Promise<Conversation> {
  const req: AstRequest = { kind: "ast-request" };
  let resp: AstResponse | AstError | undefined;
  try {
    resp = (await chrome.tabs.sendMessage(tabId, req)) as AstResponse | AstError | undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Receiving end does not exist/i.test(msg) || /Could not establish connection/i.test(msg)) {
      throw new Error("Reload the ChatGPT tab, then try again.");
    }
    throw err;
  }
  if (!resp || resp.kind !== "ast-response") {
    throw new Error("No response from content script. Reload the chat tab and try again.");
  }
  if (!resp.ok) throw new Error(resp.error);
  return validateConversation(resp.conversation);
}

// --- Download ---------------------------------------------------------------

async function downloadFromBlobUrl(
  blobUrl: string,
  mime: string,
  filename: string,
  onProgress: (p: number) => void
): Promise<void> {
  assertAllowedMime(mime);
  const downloadId = await chrome.downloads.download({
    url: blobUrl,
    filename,
    // Show Chrome's Save As dialog so the user picks the location + final name.
    saveAs: true,
    conflictAction: "uniquify",
  });
  await waitForDownloadFinished(downloadId, onProgress);
}

function waitForDownloadFinished(
  downloadId: number,
  onProgress: (p: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    let lastTotal = 0;
    const listener = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== downloadId) return;
      // chrome.downloads.onChanged also fires when bytesReceived changes
      // (no, actually it does not — it fires only when state changes. We poll
      // search() for bytesReceived if we want byte-level progress. For now
      // we move the bar 0.85 → 0.99 over a short interval.)
      if (delta.state?.current === "complete") {
        chrome.downloads.onChanged.removeListener(listener);
        clearInterval(poller);
        onProgress(1);
        resolve();
      } else if (delta.state?.current === "interrupted") {
        chrome.downloads.onChanged.removeListener(listener);
        clearInterval(poller);
        reject(new Error(`Download interrupted: ${delta.error?.current ?? "unknown"}`));
      }
    };
    chrome.downloads.onChanged.addListener(listener);
    // Poll bytesReceived for incremental progress while saving.
    const poller = setInterval(async () => {
      try {
        const items = await chrome.downloads.search({ id: downloadId });
        const item = items[0];
        if (!item) return;
        if (item.totalBytes > 0) {
          const p = Math.min(0.99, 0.85 + 0.14 * (item.bytesReceived / item.totalBytes));
          if (p > lastTotal) {
            lastTotal = p;
            onProgress(p);
          }
        }
      } catch { /* ignore */ }
    }, 250);
    setTimeout(() => {
      chrome.downloads.onChanged.removeListener(listener);
      clearInterval(poller);
      resolve();
    }, 60_000);
  });
}

// --- Export job runner ------------------------------------------------------

// Two-phase progress budget: fetch (0 → 0.10) → render (0.10 → 0.85) → save (0.85 → 1)
const FETCH_END = 0.10;
const RENDER_END = 0.85;

let currentJobId: string | null = null;
let renderTotalUnits = 1;

async function runExport(req: ExportRequest): Promise<void> {
  if (busy) {
    setStage("error", 0, { error: "Another export is already running. Please wait." });
    return;
  }
  busy = true;
  let blobUrl: string | null = null;
  const startedAt = Date.now();
  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  currentJobId = jobId;
  job = { stage: "fetching", progress: 0, format: req.format, startedAt };
  broadcast();
  try {
    const tab = await getActiveTab();
    if (!tab.id) throw new Error("Active tab has no id.");
    if (!isChatGPTUrl(tab.url)) throw new Error("Open a ChatGPT conversation tab first.");

    setStage("fetching", 0.03);
    const conv = await requestAst(tab.id);
    setStage("fetching", FETCH_END);

    // Suggested filename only — Chrome's Save As dialog lets the user override.
    const baseName = sanitizeFilename(conv.title || "chat");
    const ext = req.format === "markdown" ? "md" : req.format;
    const filename = `${baseName}.${ext}`;

    // Measure real work in the conversation. Drives both progress + ETA.
    const work = measureConversation(conv);
    renderTotalUnits = work.totalUnits;
    const langs = languagesInConversation(conv);
    console.log("[Lossless] export", {
      finalFilename: filename,
      messages: conv.messages.length,
      blocks: work.blocks,
      codeBytes: work.codeBytes,
      mathCount: work.mathCount,
      totalUnits: work.totalUnits,
      languages: langs,
    });

    setStage("rendering", FETCH_END, { filename });
    const offscreen = await callOffscreenRenderer(conv, req.format, work.totalUnits, langs, jobId);
    blobUrl = offscreen.blobUrl;

    setStage("saving", RENDER_END, { filename });
    await downloadFromBlobUrl(blobUrl, offscreen.mime, filename, p => {
      // p comes in [0,1] from the download poller; map into [RENDER_END, 1]
      const mapped = RENDER_END + p * (1 - RENDER_END);
      setStage("saving", mapped, { filename });
    });

    setStage("done", 1, { filename });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStage("error", 0, { error: msg });
  } finally {
    if (blobUrl) await revokeOffscreenBlob(blobUrl);
    busy = false;
    currentJobId = null;
  }
}

// Receive incremental progress from the offscreen renderer.
chrome.runtime.onMessage.addListener((msg: OffscreenProgress, sender) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.kind !== "offscreen-progress") return false;
  if (msg.jobId !== currentJobId) return false;
  if (renderTotalUnits <= 0) return false;
  const renderFrac = Math.min(1, Math.max(0, msg.completedUnits / renderTotalUnits));
  const mapped = FETCH_END + renderFrac * (RENDER_END - FETCH_END);
  // Never roll backwards.
  if (mapped > job.progress) setStage("rendering", mapped, { filename: job.filename });
  return false;
});

// --- Listeners --------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg: Message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (!assertExportRequest(msg)) return false;

  // Fire-and-forget: kick off the job and reply immediately. The popup
  // listens via the long-lived port for progress and final result.
  if (busy) {
    sendResponse({ kind: "export-complete", ok: false, error: "Another export is already running." });
    return false;
  }
  runExport(msg);
  sendResponse({ kind: "export-complete", ok: true, filename: "(in progress)" });
  return false;
});

// On install / update / SW startup, force the offscreen doc to close so the
// next export gets fresh code. Without this, dev iteration is painful because
// the previous offscreen page lingers with the old JS.
async function closeOffscreenIfAny() {
  try {
    const has = await chrome.offscreen.hasDocument?.();
    if (has) await chrome.offscreen.closeDocument();
  } catch { /* ignore */ }
}
chrome.runtime.onInstalled.addListener(() => { void closeOffscreenIfAny(); });
chrome.runtime.onStartup.addListener(() => { void closeOffscreenIfAny(); });
// Also close on every SW activation (file change → SW reload):
void closeOffscreenIfAny();

chrome.runtime.onConnect.addListener(port => {
  if (port.sender?.id !== chrome.runtime.id) {
    try { port.disconnect(); } catch { /* ignore */ }
    return;
  }
  if (port.name !== JOB_PORT) return;
  ports.add(port);
  // Send current snapshot immediately.
  try { port.postMessage(snapshot()); } catch { /* ignore */ }
  port.onDisconnect.addListener(() => {
    ports.delete(port);
  });
});
