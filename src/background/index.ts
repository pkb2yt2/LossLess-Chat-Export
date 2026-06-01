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
  renderStartedAt?: number;   // epoch ms when fetching ended / rendering began
  summary?: JobUpdate["summary"];
  step?: JobUpdate["step"];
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
    summary: job.summary,
    step: job.step,
  };
}

function computeEta(): number | undefined {
  if (job.stage === "idle" || job.stage === "done" || job.stage === "error") return undefined;
  // Suppress ETA during fetching — we don't know the work size yet, so
  // extrapolating from the tiny fetch progress fraction gives huge wrong
  // numbers (e.g. 100 minutes on a chat that'll finish in 30s).
  if (job.stage === "fetching") return undefined;
  // Suppress during saving too — the download poller is on an artificial
  // timer and ETA would jitter wildly.
  if (job.stage === "saving") return undefined;
  if (!job.renderStartedAt) return undefined;
  // Render maps [0.10, 0.85] of the overall progress. Compute the in-render
  // fraction so ETA reflects render work, not the (already-done) fetch.
  const renderFrac = Math.max(0, (job.progress - FETCH_END) / (RENDER_END - FETCH_END));
  if (renderFrac < 0.02) return undefined;
  const renderElapsed = (Date.now() - job.renderStartedAt) / 1000;
  const total = renderElapsed / renderFrac;
  return Math.max(0, Math.ceil(total - renderElapsed));
}

function setStage(stage: JobStage, progress: number, extra: Partial<JobState> = {}) {
  // Merge `step` shallowly so partial updates (e.g. only messageIndex) don't
  // erase fields the renderer already reported (e.g. pageIndex).
  const mergedStep =
    extra.step !== undefined ? { ...(job.step ?? {}), ...extra.step } : job.step;
  job = { ...job, stage, progress, ...extra, step: mergedStep };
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
  totalMessages: number,
  estPages: number,
  languages: string[],
  jobId: string
): Promise<{ blobUrl: string; mime: string; size: number }> {
  await ensureOffscreenDocument();
  const req: OffscreenRenderRequest = {
    kind: "offscreen-render",
    format,
    conversation: conv,
    totalUnits,
    totalMessages,
    estPages,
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

function isSupportedChatUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https:\/\/(chatgpt\.com|chat\.openai\.com|claude\.ai|gemini\.google\.com|grok\.com|(?:www\.)?perplexity\.ai|chat\.deepseek\.com)\//.test(url);
}

// Request the AST from the content script via a persistent Port instead of
// chrome.tabs.sendMessage. Reason: sendMessage has a hard 30-second timeout
// before Chrome closes the message channel; long Gemini chats (heavy math,
// dozens of messages) take longer than that to walk + parse.
//
// IMPORTANT: MV3 service workers go idle after ~30 seconds without any event.
// A port being open is NOT enough to keep the SW alive — Chrome considers
// the SW idle once it stops dispatching event handlers. To keep both ends
// alive during a long walk, we ping the port every 20s, which counts as an
// event for both sides. The content-script side just sees pings on its
// port.onMessage and ignores them.
async function requestAst(tabId: number): Promise<Conversation> {
  console.log("[Lossless] SW: opening ast port to tab", tabId);
  const t0 = Date.now();
  return new Promise<Conversation>((resolve, reject) => {
    let port: chrome.runtime.Port;
    try {
      port = chrome.tabs.connect(tabId, { name: "lossless-ast" });
    } catch (err) {
      reject(new Error("Reload the chat tab, then try again."));
      return;
    }
    let settled = false;

    // Keepalive: ping the port every 20s. Each post is an event delivered to
    // the content script, which keeps both sides of the channel active even
    // when the SW would otherwise idle out.
    const keepaliveTimer = setInterval(() => {
      if (settled) return;
      try { port.postMessage({ kind: "ping" }); } catch { /* port closed */ }
    }, 20_000);

    const cleanup = () => {
      clearInterval(keepaliveTimer);
      try { port.disconnect(); } catch { /* ignore */ }
    };
    port.onMessage.addListener((msg: AstResponse | AstError | { kind?: string }) => {
      if (settled) return;
      // Ignore keepalive pongs from the content script (and any other
      // unrecognized chatter).
      if (!msg || (msg as { kind?: string }).kind !== "ast-response") return;
      const m = msg as AstResponse | AstError;
      settled = true;
      cleanup();
      if (!m.ok) {
        reject(new Error(m.error));
        return;
      }
      console.log(`[Lossless] SW: ast-response over port after ${Date.now() - t0}ms`);
      try {
        const validated = validateConversation(m.conversation);
        console.log(`[Lossless] SW: validated AST, ${validated.messages.length} messages`);
        resolve(validated);
      } catch (e) {
        reject(e);
      }
    });
    port.onDisconnect.addListener(() => {
      clearInterval(keepaliveTimer);
      if (settled) return;
      settled = true;
      const lastErr = chrome.runtime.lastError?.message;
      const elapsed = Date.now() - t0;
      console.error(`[Lossless] SW: port disconnected after ${elapsed}ms before response. lastError:`, lastErr);
      if (lastErr && /Receiving end does not exist|Could not establish/i.test(lastErr)) {
        reject(new Error("Reload the chat tab, then try again."));
      } else {
        reject(new Error("Connection closed before the chat finished loading. Try a shorter chat or reload the tab."));
      }
    });
    // Kick off the work on the content-script side.
    port.postMessage({ kind: "ast-request" } satisfies AstRequest);
  });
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
// Progress bar windows. fetch can take 30+s on a long Claude chat — give it
// real bar real-estate so the user sees motion. Render is fast once we have
// the AST; save is near-instant.
const FETCH_END = 0.40;
const RENDER_END = 0.90;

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
  job = {
    stage: "fetching",
    progress: 0,
    format: req.format,
    startedAt,
    summary: undefined,
    step: undefined,
  };
  broadcast();
  try {
    const tab = await getActiveTab();
    if (!tab.id) throw new Error("Active tab has no id.");
    if (!isSupportedChatUrl(tab.url)) {
      throw new Error("Open a ChatGPT, Claude, Gemini, Grok, Perplexity, or DeepSeek conversation tab first.");
    }

    setStage("fetching", 0.03);
    const tReqStart = Date.now();
    console.log("[Lossless] SW: requestAst started");
    const conv = await requestAst(tab.id);
    const reqMs = Date.now() - tReqStart;
    // Roughly estimate AST byte size by JSON-stringifying. Useful if message
    // transport is the bottleneck.
    let astBytes = 0;
    try { astBytes = JSON.stringify(conv).length; } catch { /* ignore */ }
    console.log(`[Lossless] SW: requestAst returned in ${reqMs}ms, AST ~${(astBytes / 1024).toFixed(0)} KB, ${conv.messages.length} messages`);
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
      messages: work.messages,
      headings: work.headings,
      estPages: work.estPages,
      blocks: work.blocks,
      codeBytes: work.codeBytes,
      mathCount: work.mathCount,
      totalUnits: work.totalUnits,
      languages: langs,
    });

    // Broadcast the up-front summary so the popup can show
    // "42 messages · 17 headings · ~28 pages" before render even starts.
    const summary = {
      messages: work.messages,
      headings: work.headings,
      estPages: work.estPages,
    };
    setStage("rendering", FETCH_END, {
      filename,
      summary,
      step: { totalMessages: work.messages, totalPages: work.estPages },
      renderStartedAt: Date.now(),
    });
    const offscreen = await callOffscreenRenderer(
      conv,
      req.format,
      work.totalUnits,
      work.messages,
      work.estPages,
      langs,
      jobId
    );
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

// Receive incremental progress from the content script during AST building.
// Translates into the [0, FETCH_END=0.40] fetch window. Most of FETCH_END
// goes to fetch + walk because those are the actual slow parts for long
// chats — auth and parse are sub-second.
const FETCH_PHASES: Record<string, [number, number]> = {
  auth:  [0.01, 0.03],   // 2% — checking session
  fetch: [0.03, 0.25],   // 22% — downloading conversation JSON
  parse: [0.25, 0.28],   // 3% — JSON.parse
  walk:  [0.28, 0.40],   // 12% — walking message tree → AST
};
chrome.runtime.onMessage.addListener(
  (msg: { kind?: string; phase?: keyof typeof FETCH_PHASES; completed?: number; total?: number; label?: string }, sender) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (msg?.kind !== "ast-progress") return false;
    if (job.stage !== "fetching") return false;
    const range = msg.phase ? FETCH_PHASES[msg.phase] : undefined;
    if (!range) return false;
    const [lo, hi] = range;
    let p = lo;
    if (typeof msg.completed === "number" && typeof msg.total === "number" && msg.total > 0) {
      const f = Math.min(1, Math.max(0, msg.completed / msg.total));
      p = lo + f * (hi - lo);
    } else {
      p = hi;
    }
    // Build a human label so the popup says something specific.
    let fetchLabel = "";
    switch (msg.phase) {
      case "auth":  fetchLabel = "Checking session…"; break;
      case "fetch":
        if (msg.completed !== undefined && msg.total) {
          const pct = Math.round((msg.completed / msg.total) * 100);
          fetchLabel = `Downloading conversation… ${pct}%`;
        } else {
          fetchLabel = "Downloading conversation…";
        }
        break;
      case "parse": fetchLabel = "Parsing…"; break;
      case "walk":
        if (msg.completed !== undefined && msg.total) {
          fetchLabel = `Reading messages: ${msg.completed} of ${msg.total}`;
        } else {
          fetchLabel = "Reading messages…";
        }
        break;
    }
    const progressed = p > job.progress;
    if (progressed) {
      setStage("fetching", p, { step: { fetchLabel } });
    } else {
      // Even if bar didn't advance, push the label through so the user sees
      // activity (e.g. byte-progress ticks under the same phase).
      setStage("fetching", job.progress, { step: { fetchLabel } });
    }
    return false;
  }
);

// Receive incremental progress from the offscreen renderer.
chrome.runtime.onMessage.addListener((msg: OffscreenProgress, sender) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.kind !== "offscreen-progress") return false;
  if (msg.jobId !== currentJobId) return false;
  if (renderTotalUnits <= 0) return false;
  const renderFrac = Math.min(1, Math.max(0, msg.completedUnits / renderTotalUnits));
  const mapped = FETCH_END + renderFrac * (RENDER_END - FETCH_END);

  // Build a step delta from whatever fields the renderer reported.
  const stepDelta: NonNullable<JobUpdate["step"]> = {};
  if (msg.messageIndex !== undefined) stepDelta.messageIndex = msg.messageIndex;
  if (msg.totalMessages !== undefined) stepDelta.totalMessages = msg.totalMessages;
  if (msg.currentRole !== undefined) stepDelta.currentRole = msg.currentRole;
  if (msg.pageIndex !== undefined) stepDelta.pageIndex = msg.pageIndex;
  if (msg.totalPages !== undefined) stepDelta.totalPages = msg.totalPages;
  const hasStep = Object.keys(stepDelta).length > 0;

  // Always forward step deltas, even if progress hasn't moved enough to
  // re-broadcast otherwise (e.g. a new page started but the unit count is
  // unchanged this tick).
  if (mapped > job.progress) {
    setStage("rendering", mapped, hasStep ? { filename: job.filename, step: stepDelta } : { filename: job.filename });
  } else if (hasStep) {
    setStage("rendering", job.progress, { filename: job.filename, step: stepDelta });
  }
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

// Eagerly warm: close any stale offscreen doc, then create a fresh one so it
// preloads Shiki, Temml, and other heavy modules BEFORE the user clicks Export.
// Result: the very first export is fast instead of paying ~1s of module load.
async function recycleOffscreenForWarmup() {
  await closeOffscreenIfAny();
  try {
    await ensureOffscreenDocument();
  } catch { /* offscreen creation has its own retry path */ }
}
chrome.runtime.onInstalled.addListener(() => { void recycleOffscreenForWarmup(); });
chrome.runtime.onStartup.addListener(() => { void recycleOffscreenForWarmup(); });
// Also recycle on every SW activation (file change → SW reload):
void recycleOffscreenForWarmup();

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
