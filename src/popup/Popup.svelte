<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { ExportFormat, ExportRequest, JobUpdate } from "../lib/messages";

  let format = $state<ExportFormat>("pdf");
  let job = $state<JobUpdate>({
    kind: "job-update",
    stage: "idle",
    progress: 0,
  });

  let port: chrome.runtime.Port | null = null;

  const busy = $derived(
    job.stage === "fetching" || job.stage === "rendering" || job.stage === "saving"
  );

  const percent = $derived(Math.round(job.progress * 100));

  const stageLabel = $derived.by(() => {
    switch (job.stage) {
      case "fetching": return "Reading conversation…";
      case "rendering": return "Building file…";
      case "saving": return "Saving…";
      case "done": return `Saved${job.filename ? `: ${job.filename}` : ""}`;
      case "error": return job.error || "Something went wrong.";
      case "idle": return "";
    }
  });

  const statusKind = $derived.by(() => {
    if (job.stage === "done") return "success";
    if (job.stage === "error") return "error";
    if (busy) return "info";
    return null;
  });

  onMount(async () => {
    try {
      const stored = await chrome.storage.local.get(["lossless_format"]);
      if (
        stored.lossless_format === "markdown" ||
        stored.lossless_format === "docx" ||
        stored.lossless_format === "pdf"
      ) {
        format = stored.lossless_format;
      }
    } catch { /* ignore */ }

    try {
      port = chrome.runtime.connect({ name: "lossless-job" });
      port.onMessage.addListener((msg: JobUpdate) => {
        if (msg?.kind === "job-update") job = msg;
      });
      port.onDisconnect.addListener(() => {
        port = null;
      });
    } catch (err) {
      job = {
        kind: "job-update",
        stage: "error",
        progress: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  onDestroy(() => {
    try { port?.disconnect(); } catch { /* ignore */ }
  });

  $effect(() => {
    chrome.storage.local.set({ lossless_format: format }).catch(() => {});
  });

  async function handleExport() {
    const req: ExportRequest = {
      kind: "export-request",
      format,
    };
    try {
      await chrome.runtime.sendMessage(req);
    } catch (err) {
      job = {
        kind: "job-update",
        stage: "error",
        progress: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function formatEta(seconds: number | undefined): string {
    if (seconds == null) return "";
    if (seconds < 1) return "almost done";
    if (seconds < 60) return `${seconds}s left`;
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}m ${s}s left`;
  }
</script>

<div class="header">
  <div>
    <div class="brand">Lossless</div>
    <div class="tagline">Editable AI chat export</div>
  </div>
</div>

<div class="formats">
  <button
    class="format-btn"
    class:selected={format === "pdf"}
    onclick={() => (format = "pdf")}
    disabled={busy}
  >
    PDF
  </button>
  <button
    class="format-btn"
    class:selected={format === "docx"}
    onclick={() => (format = "docx")}
    disabled={busy}
  >
    DOCX
  </button>
  <button
    class="format-btn"
    class:selected={format === "markdown"}
    onclick={() => (format = "markdown")}
    disabled={busy}
  >
    Markdown
  </button>
</div>

<button class="export-btn" onclick={handleExport} disabled={busy}>
  {busy ? "Exporting…" : "Export this chat"}
</button>

{#if busy}
  <div class="progress-wrap">
    <div class="progress-bar" style="width: {percent}%"></div>
  </div>
  <div class="progress-info">
    <span>{stageLabel}</span>
    <span class="eta">{formatEta(job.etaSeconds)}</span>
  </div>
{:else if statusKind}
  <div class="status {statusKind}">{stageLabel}</div>
{/if}

<div class="footer">
  Local-only · Nothing leaves your browser
</div>
