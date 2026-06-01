# Lossless

**Editable AI chat exports. Every detail preserved.**

A Chrome (MV3) extension that exports your AI conversations to **DOCX**, **PDF**, and **Markdown** — with the content still *editable*, not flattened into screenshots.

Supported platforms: **ChatGPT · Claude · Gemini · Grok · Perplexity · DeepSeek**

---

## The problem this solves

Every other AI-chat exporter rasterizes math, code, and tables into PNG images. You get a document you can't edit, can't copy from, and can't search.

Lossless keeps everything live:

- **Math** opens in Word's equation editor — real OMML, generated from the original LaTeX, not a picture of an equation.
- **Code** is copyable, syntax-highlighted text (Shiki tokenization → colored runs), not a screenshot.
- **Tables** are real Word tables with real cells, not flattened images.
- **Images** are embedded natively at full resolution.
- **PDFs** have selectable, searchable text with embedded fonts.

And it's **local-only** — the conversation is read from the tab you already have open, rendered in your browser, and saved to disk. No servers, no telemetry, no external requests.

## Demo

**Exporting a math-heavy ChatGPT chat — local-only, nothing leaves the browser:**

![Lossless popup exporting a ChatGPT conversation full of LaTeX](docs/demo-popup.png)

**The exported DOCX, opened in Word — the equation is live in Word's equation editor, not an image:**

![Exported DOCX with an equation selected in Word's equation editor](docs/demo-docx-math.png)

Sample outputs from that same conversation are in [`docs/`](docs/) — download and open them yourself:
[`demo-export.docx`](docs/demo-export.docx) · [`demo-export.pdf`](docs/demo-export.pdf)

## How it works

```
Content script (per-platform adapter)
    │  reads the conversation from the platform's own backend
    │  (same-origin fetch, your existing session) → normalized AST
    ▼
Service worker (orchestrator)
    │  validates the AST, measures the work, drives progress + ETA
    ▼
Offscreen document (renderer host)
    │  Markdown · DOCX · PDF
    ▼
chrome.downloads → file on disk
```

A few design decisions worth calling out:

- **One AST, many renderers.** Each platform adapter produces the same `Conversation` shape (`src/ast/types.ts`); each renderer consumes it. Adding a platform is one adapter; adding a format is one renderer.
- **Adapters fetch, they don't scrape.** Chat UIs virtualize scroll, hide branches, and change selectors constantly. Reading each platform's own conversation JSON is lossless and stable — markdown comes back as markdown, so nothing is lost in rendering round-trips.
- **Rendering runs in an offscreen document.** DOCX/PDF generation needs DOM and Blob APIs that don't exist in a service worker, so the SW spins up an offscreen page, preloads the heavy modules (Shiki, Temml), and renders there.
- **Long chats survive MV3's quirks.** MV3 service workers idle out after ~30s and `tabs.sendMessage` has a hard 30s timeout. The AST is requested over a long-lived port with a 20s keepalive ping so heavy chats (lots of math, dozens of messages) finish without the channel dropping.

## The editable-math pipeline

This is the part that makes Lossless different, so it's worth spelling out:

```
LaTeX  ──Temml──▶  MathML  ──mathml2omml──▶  OMML  ──xml-js + docx──▶  editable equation
```

The OMML lands in the DOCX as a real `m:oMath` element, so double-clicking the equation in Word opens it in the equation editor. PDFs take a parallel path (KaTeX → layout) to keep math sharp and text searchable. Unrenderable TeX falls back to readable text rather than breaking the document.

## Tech stack

| Concern | Library |
|---|---|
| Build (MV3) | Vite + `@crxjs/vite-plugin` |
| Popup UI | TypeScript + Svelte 5 |
| DOCX | `docx` |
| PDF | `pdf-lib` + `@pdf-lib/fontkit` (embedded fonts → searchable text) |
| Editable math (Word) | Temml + `mathml2omml` |
| Math rendering (PDF) | KaTeX |
| Code highlighting | Shiki |

Everything is bundled into the extension — the user installs nothing.

## Development

```bash
npm install
npm run dev       # HMR for the popup; rebuilds content scripts on change
npm run build     # production build → dist/
npm run typecheck # svelte-check + tsc
```

Then load `dist/` as an unpacked extension at `chrome://extensions` (Developer mode → Load unpacked).

## Project layout

```
src/
  ast/         shared Conversation type — the contract between adapters and renderers
  content/     one adapter per platform (chatgpt, claude, gemini, grok, perplexity, deepseek)
  background/  service worker — job orchestration, progress, downloads
  offscreen/   renderer host (DOM/Blob APIs for docx & pdf)
  renderers/   markdown · docx · pdf
  lib/         markdown parser, message types, AST validation, work measurement
  popup/       Svelte popup UI
```

## Security & privacy

Local-first by design — no telemetry, no external requests, strict CSP, sender-validated messaging, AST validation, filename sanitization, and a MIME allowlist on downloads. See [SECURITY.md](SECURITY.md) for the full model.

## License

Source-available for review. Not licensed for redistribution. See the repository for details.
