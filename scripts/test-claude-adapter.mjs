// Unit test for the Claude adapter — uses the sample JSON the user provided.
// Tests the message extraction + branch traversal without hitting the network.

import { writeFileSync } from "node:fs";

const sample = {
  uuid: "d1ae5de6-f2d3-4c6c-bca2-d61a503bf23d",
  name: "Greeting",
  model: "claude-sonnet-4-6",
  created_at: "2026-05-21T12:48:04.858286Z",
  current_leaf_message_uuid: "019e4a95-e6db-71cb-be4b-64c78f0829cd",
  chat_messages: [
    {
      uuid: "019e4a94-2dca-7ed3-947f-62df451c6e40",
      content: [{ type: "text", text: "hi", citations: [] }],
      sender: "human",
      index: 0,
      created_at: "2026-05-21T12:48:05.125933Z",
      parent_message_uuid: "00000000-0000-4000-8000-000000000000",
    },
    {
      uuid: "019e4a94-2dca-7903-814e-b0aff9e612f9",
      content: [{ type: "text", text: " Hi! How can I help you today?", citations: [] }],
      sender: "assistant",
      index: 1,
      created_at: "2026-05-21T12:48:07.749069Z",
      parent_message_uuid: "019e4a94-2dca-7ed3-947f-62df451c6e40",
    },
    {
      uuid: "019e4a95-e6db-7a3e-b6e2-24a4c272a12f",
      content: [{ type: "text", text: "what can you do for me", citations: [] }],
      sender: "human",
      index: 2,
      created_at: "2026-05-21T12:49:58.353864Z",
      parent_message_uuid: "019e4a94-2dca-7903-814e-b0aff9e612f9",
    },
    {
      uuid: "019e4a95-e6db-71cb-be4b-64c78f0829cd",
      content: [
        { type: "text", text: " ", citations: [] },
        {
          type: "thinking",
          thinking: "The user wants to know what I can do for them.",
          summaries: [{ summary: "Thinking about capabilities." }],
          cut_off: false,
          truncated: false,
        },
        { type: "text", text: "Quite a lot! Here's a quick overview:\n\n**Writing**\n- Draft emails\n- Edit your writing", citations: [] },
      ],
      sender: "assistant",
      index: 3,
      created_at: "2026-05-21T12:50:04.787992Z",
      parent_message_uuid: "019e4a95-e6db-7a3e-b6e2-24a4c272a12f",
    },
  ],
};

// Inline copy of the extraction logic — keep in sync with src/content/claude.ts
function extractMarkdown(msg) {
  if (!Array.isArray(msg.content) || msg.content.length === 0) return (msg.text ?? "").trim();
  const parts = [];
  for (const block of msg.content) {
    if (block.type === "text") {
      const t = block.text ?? "";
      if (t.trim()) parts.push(t);
    } else if (block.type === "thinking") {
      const t = (block.thinking ?? "").trim();
      if (!t) continue;
      const lines = t.split("\n").map(l => "> " + l).join("\n");
      parts.push(`**Thinking**\n${lines}`);
    }
  }
  return parts.join("\n\n").trim();
}

function flattenActiveBranch(data) {
  const byId = new Map();
  for (const m of data.chat_messages) byId.set(m.uuid, m);
  const leaf = data.current_leaf_message_uuid;
  const path = [];
  const seen = new Set();
  let cursor = leaf;
  while (cursor && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    path.push(node);
    cursor = node.parent_message_uuid;
    if (!cursor || cursor.startsWith("00000000")) break;
  }
  return path.reverse();
}

const branch = flattenActiveBranch(sample);
console.log("Active branch:", branch.length, "messages");
for (const msg of branch) {
  const md = extractMarkdown(msg);
  console.log("---");
  console.log(`[${msg.sender}] ${msg.uuid.slice(0, 8)}`);
  console.log(md);
}

// Sanity checks
const errors = [];
if (branch.length !== 4) errors.push(`Expected 4 messages, got ${branch.length}`);
if (branch[0].sender !== "human" || branch[1].sender !== "assistant") errors.push("Order wrong");
const lastMd = extractMarkdown(branch[3]);
if (!lastMd.includes("Writing")) errors.push("Last assistant message missing Writing section");
if (!lastMd.includes("**Thinking**")) errors.push("Thinking block dropped");
if (errors.length) {
  console.log("\nFAILED:");
  for (const e of errors) console.log("  •", e);
  process.exit(1);
}
console.log("\nAll checks passed ✓");
