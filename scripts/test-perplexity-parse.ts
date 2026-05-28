// Local repro of the Perplexity adapter's transformation logic against an
// extracted thread JSON. Imports the SAME markdown parser the content script
// uses (no chrome.* deps needed) and inlines the small bit of perplexity.ts
// that picks block/answer fields. Times out per-message in case parseMarkdown
// hangs on novel content.
//
// Usage: npx tsx scripts/test-perplexity-parse.ts [path-to-thread.json]
// Default: D:\tmp\LossLess_temp\perplexity\thread_full.json

import fs from "node:fs";
import path from "node:path";
import { parseMarkdown } from "../src/lib/markdown-parser";

interface PPLXMarkdownBlock {
  progress?: string;
  chunks?: string[];
  answer?: string;
}
interface PPLXWebResult {
  name?: string;
  url?: string;
  snippet?: string;
  meta_data?: { images?: string[] };
  is_image?: boolean;
}
interface PPLXBlock {
  intended_usage?: string;
  markdown_block?: PPLXMarkdownBlock;
  web_result_block?: { web_results?: PPLXWebResult[] };
}
interface PPLXEntry {
  uuid: string;
  query_str: string;
  blocks: PPLXBlock[];
  thread_title?: string;
  display_model?: string;
  updated_datetime?: string;
}
interface PPLXThread {
  entries: PPLXEntry[];
  thread_metadata?: { title?: string; created_at?: string };
}

const argPath = process.argv[2];
const DEFAULT = "D:\\tmp\\LossLess_temp\\perplexity\\thread_full.json";
const inputPath = argPath ?? DEFAULT;

if (!fs.existsSync(inputPath)) {
  console.error(`Input file not found: ${inputPath}`);
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(inputPath, "utf8")) as PPLXThread;
console.log(`Loaded thread from ${path.basename(inputPath)}: ${data.entries.length} entries`);
console.log(`Title: ${JSON.stringify(data.thread_metadata?.title?.slice(0, 80))}`);

function findAnswer(e: PPLXEntry): string {
  const cands: PPLXMarkdownBlock[] = [];
  for (const b of e.blocks) {
    if (b.markdown_block && b.intended_usage === "ask_text_0_markdown") cands.unshift(b.markdown_block);
    else if (b.markdown_block && b.intended_usage === "ask_text") cands.push(b.markdown_block);
  }
  for (const mb of cands) {
    const a = (mb.answer ?? "").trim();
    if (a) return a;
    if (Array.isArray(mb.chunks) && mb.chunks.length) {
      const joined = mb.chunks.join("").trim();
      if (joined) return joined;
    }
  }
  return "";
}
function findWebResults(e: PPLXEntry): PPLXWebResult[] {
  for (const b of e.blocks) {
    if (b.intended_usage === "web_results" && b.web_result_block?.web_results) {
      return b.web_result_block.web_results;
    }
  }
  return [];
}
function buildSourcesSection(results: PPLXWebResult[]): string {
  if (!results.length) return "";
  const lines = ["", "**Sources**", ""];
  results.forEach((r, i) => {
    const title = (r.name ?? r.url ?? "(untitled)").trim();
    const url = (r.url ?? "").trim();
    lines.push(url ? `${i + 1}. [${title}](${url})` : `${i + 1}. ${title}`);
  });
  return lines.join("\n");
}

function watchdogParse(src: string, timeoutMs: number): { blocks: unknown[]; ms: number } {
  const t0 = Date.now();
  let alive = true;
  const tick = setInterval(() => {
    if (!alive) return;
    if (Date.now() - t0 > timeoutMs) {
      console.error(`!! parseMarkdown still running after ${Date.now() - t0}ms`);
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

let totalMessages = 0;
let totalBlocks = 0;
const histogram: Record<string, number> = {};

for (let i = 0; i < data.entries.length; i++) {
  const e = data.entries[i];
  const answer = findAnswer(e);
  const results = findWebResults(e);
  console.log(`\n=== entry ${i} ${e.uuid.slice(0, 8)} ===`);
  console.log(`  query:    "${e.query_str.slice(0, 80)}${e.query_str.length > 80 ? '…' : ''}" (${e.query_str.length} chars)`);
  console.log(`  answer:   ${answer.length} chars, web_results: ${results.length}`);

  if (e.query_str) {
    try {
      const { blocks, ms } = watchdogParse(e.query_str, 5000);
      console.log(`  USER msg parsed: ${blocks.length} blocks in ${ms}ms`);
      totalMessages++;
      totalBlocks += blocks.length;
      for (const b of blocks as { type: string }[]) histogram[b.type] = (histogram[b.type] ?? 0) + 1;
    } catch (err) {
      console.error(`  USER parse failed:`, (err as Error).message);
    }
  }
  if (answer) {
    const fullMd = answer + buildSourcesSection(results);
    try {
      const { blocks, ms } = watchdogParse(fullMd, 10_000);
      console.log(`  AST msg parsed:  ${blocks.length} blocks in ${ms}ms`);
      totalMessages++;
      totalBlocks += blocks.length;
      for (const b of blocks as { type: string }[]) histogram[b.type] = (histogram[b.type] ?? 0) + 1;
    } catch (err) {
      console.error(`  AST parse failed:`, (err as Error).message);
    }
  }
}

console.log(`\n--- TOTALS ---`);
console.log(`messages: ${totalMessages}`);
console.log(`blocks:   ${totalBlocks}`);
console.log(`block histogram:`, histogram);
