// Local repro for the "stuck at 3 of 4" hang in the Grok export.
// Reads the markdown body extracted from grok.com_FULL.har and runs the same
// markdown parser the content script uses. Times out after 5s per message so
// an infinite loop in parseMarkdown shows up here instead of silently hanging.
//
// Run with: npx tsx scripts/test-grok-parse.ts <path-to-load-responses.json>
//
// Defaults to D:\tmp\LossLess_temp\grok\load-responses.json if no path given.

import fs from "node:fs";
import path from "node:path";
import { parseMarkdown } from "../src/lib/markdown-parser";

interface GrokThinkingStep { text?: string[]; tags?: string[]; }
interface GrokResponse {
  responseId: string;
  message: string;
  sender: "human" | "ASSISTANT" | string;
  parentResponseId?: string;
  steps?: GrokThinkingStep[];
  cardAttachmentsJson?: string[];
}
interface LoadResponsesBody { responses: GrokResponse[]; }

// Inline reimpl of grok.ts's image card parser so we can exercise it under
// Node (no chrome.* stubs needed).
const ASSETS = "https://assets.grok.com/";
function abs(rel: string): string {
  if (/^https?:\/\//i.test(rel)) return rel;
  return ASSETS + rel.replace(/^\/+/, "");
}
interface Chunk { imageUrl?: string; imageUuid?: string; seq?: number; progress?: number; imagePrompt?: { prompt?: string } }
interface Card { id?: string; cardType?: string; image_chunk?: Chunk }
function extractGenerated(r: GrokResponse): { url: string; alt: string }[] {
  const cards = r.cardAttachmentsJson;
  if (!Array.isArray(cards)) return [];
  const best = new Map<string, Chunk>();
  for (const raw of cards) {
    let card: Card;
    try { card = JSON.parse(raw) as Card; } catch { continue; }
    if (card.cardType !== "generated_image_card") continue;
    const c = card.image_chunk;
    if (!c?.imageUrl) continue;
    const key = card.id ?? c.imageUuid ?? c.imageUrl;
    const score = (c.progress ?? 0) * 1000 + (c.seq ?? 0);
    const prev = best.get(key);
    const prevScore = prev ? ((prev.progress ?? 0) * 1000 + (prev.seq ?? 0)) : -1;
    if (score > prevScore) best.set(key, c);
  }
  return [...best.values()].map(c => ({
    url: abs(c.imageUrl!),
    alt: c.imagePrompt?.prompt ?? "Generated image",
  }));
}
function stripRender(md: string): string {
  return md.replace(/<grok:render\b[\s\S]*?<\/grok:render>/g, "").trim();
}

const argPath = process.argv[2];
const DEFAULT = "D:\\tmp\\LossLess_temp\\grok\\load-responses.json";
const inputPath = argPath ?? DEFAULT;

if (!fs.existsSync(inputPath)) {
  console.error(`Input file not found: ${inputPath}`);
  console.error(`Usage: npx tsx scripts/test-grok-parse.ts <load-responses.json>`);
  process.exit(1);
}

const body = JSON.parse(fs.readFileSync(inputPath, "utf8")) as LoadResponsesBody;
console.log(`Loaded ${body.responses.length} responses from ${path.basename(inputPath)}`);

function watchdogParse(src: string, timeoutMs: number): { blocks: unknown[]; ms: number } {
  // Node has no preemptive cancellation, so the watchdog can't actually stop a
  // hung synchronous loop — but it CAN print a heartbeat that proves the loop
  // never returned. The script itself is then killed by an outer timeout (or
  // Ctrl+C). Run with: timeout 10s npx tsx scripts/test-grok-parse.ts
  const t0 = Date.now();
  let alive = true;
  const tick = setInterval(() => {
    if (!alive) return;
    const elapsed = Date.now() - t0;
    if (elapsed > timeoutMs) {
      console.error(`!! parseMarkdown still running after ${elapsed}ms — likely infinite loop`);
      // Don't clear interval; let the user see successive ticks.
    }
  }, 1000);
  try {
    const blocks = parseMarkdown(src);
    alive = false;
    clearInterval(tick);
    return { blocks, ms: Date.now() - t0 };
  } catch (e) {
    alive = false;
    clearInterval(tick);
    throw e;
  }
}

for (let i = 0; i < body.responses.length; i++) {
  const r = body.responses[i];
  const tag = `[${i}] ${r.responseId.slice(0, 8)} ${r.sender.padEnd(9)} len=${r.message.length}`;
  const images = extractGenerated(r);
  if (images.length) {
    console.log(`${tag} images:`, images);
  }
  const stripped = stripRender(r.message);
  console.log(`\n${tag} — parsing… (stripped len=${stripped.length})`);
  try {
    const { blocks, ms } = watchdogParse(stripped, 3000);
    console.log(`${tag} OK in ${ms}ms → ${blocks.length} blocks`);
    if (i === body.responses.length - 1) {
      // Show block-type histogram for the long final reply.
      const hist: Record<string, number> = {};
      for (const b of blocks as { type: string }[]) {
        hist[b.type] = (hist[b.type] ?? 0) + 1;
      }
      console.log("  block histogram:", hist);
    }
  } catch (e) {
    console.error(`${tag} THREW:`, (e as Error).message);
  }
}

console.log("\nDone.");
