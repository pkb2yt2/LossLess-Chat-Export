// Lossless AST — platform-agnostic representation of an AI chat.
// Every adapter (chatgpt.ts, claude.ts, gemini.ts, grok.ts, perplexity.ts)
// outputs a Conversation. Every renderer (markdown, docx, pdf) consumes one.

export type Role = "user" | "assistant" | "system" | "tool";

export interface Conversation {
  title: string;
  platform: "chatgpt" | "claude" | "gemini" | "grok" | "perplexity" | "deepseek";
  model?: string;
  createdAt?: string;
  url?: string;
  messages: Message[];
}

export interface Message {
  id: string;
  role: Role;
  createdAt?: string;
  blocks: Block[];
}

// Block-level nodes.
export type Block =
  | HeadingBlock
  | ParagraphBlock
  | ListBlock
  | BlockquoteBlock
  | CodeBlock
  | MathBlock
  | TableBlock
  | ImageBlock
  | MermaidBlock
  | HorizontalRule
  | CitationBlock;

export interface HeadingBlock {
  type: "heading";
  level: 1 | 2 | 3 | 4 | 5 | 6;
  children: Inline[];
}

export interface ParagraphBlock {
  type: "paragraph";
  children: Inline[];
}

export interface ListBlock {
  type: "list";
  ordered: boolean;
  start?: number;
  items: ListItem[];
}

export interface ListItem {
  // A list item can contain block-level content (nested lists, paragraphs, code, etc.)
  children: Block[];
}

export interface BlockquoteBlock {
  type: "blockquote";
  children: Block[];
}

export interface CodeBlock {
  type: "code";
  lang: string;
  source: string;
  // Optionally pre-tokenized by Shiki for renderers that want colored runs.
  tokens?: CodeToken[][];
}

export interface CodeToken {
  text: string;
  color?: string;        // hex without #
  bold?: boolean;
  italic?: boolean;
}

export interface MathBlock {
  type: "math";
  display: "block" | "inline-block";  // block-display only; inline math lives in InlineMath
  tex: string;
  mathml?: string;       // populated by adapter or lazy-rendered by renderer
}

export interface TableBlock {
  type: "table";
  header: TableCell[];
  rows: TableCell[][];
  alignments: Array<"left" | "center" | "right" | null>;
}

export interface TableCell {
  children: Inline[];
}

export interface ImageBlock {
  type: "image";
  src: string;
  alt: string;
  title?: string;
  // Adapters populate either `bytesB64` (preferred — survives Chrome's
  // runtime-messaging JSON serialization) or `bytes`. The offscreen renderer
  // normalizes `bytesB64` → `bytes` on receipt before dispatching.
  bytesB64?: string;
  bytes?: Uint8Array;
  mime?: string;
}

export interface MermaidBlock {
  type: "mermaid";
  source: string;        // mermaid source text — always preserved
  svg?: string;          // rendered svg (vector, embeddable in DOCX/PDF)
}

export interface HorizontalRule {
  type: "hr";
}

export interface CitationBlock {
  type: "citation";
  url: string;
  title: string;
  snippet?: string;
}

// Inline-level nodes.
export type Inline =
  | TextInline
  | BoldInline
  | ItalicInline
  | StrikeInline
  | CodeInline
  | LinkInline
  | MathInline
  | LineBreak;

export interface TextInline {
  type: "text";
  value: string;
}

export interface BoldInline {
  type: "bold";
  children: Inline[];
}

export interface ItalicInline {
  type: "italic";
  children: Inline[];
}

export interface StrikeInline {
  type: "strike";
  children: Inline[];
}

export interface CodeInline {
  type: "code";
  value: string;
}

export interface LinkInline {
  type: "link";
  href: string;
  children: Inline[];
}

export interface MathInline {
  type: "math-inline";
  tex: string;
  mathml?: string;
}

export interface LineBreak {
  type: "br";
}

// Helpers
export const text = (value: string): TextInline => ({ type: "text", value });
export const br = (): LineBreak => ({ type: "br" });
