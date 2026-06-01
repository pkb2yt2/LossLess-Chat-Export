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

## Install

Lossless isn't on the Chrome Web Store yet, so you load it as an unpacked extension:

1. Download or clone this repo, then build it:
   ```bash
   npm install
   npm run build      # outputs the extension into dist/
   ```
2. Open `chrome://extensions` in Chrome (or any Chromium browser — Edge, Brave, Arc).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `dist/` folder.
5. Pin the Lossless icon to your toolbar so it's one click away.

That's it — no account, no sign-in, no server.

## How to use it

1. Open a conversation on any supported platform: **ChatGPT, Claude, Gemini, Grok, Perplexity, or DeepSeek**.
2. Click the **Lossless** icon in your toolbar.
3. Pick a format — **PDF**, **DOCX**, or **Markdown**.
4. Click **Export this chat**.
5. The popup shows live progress (reading → rendering → saving). When Chrome's *Save As* dialog appears, choose where to save.

The whole conversation is exported — including branches and long chats that aren't fully scrolled into view — because Lossless reads the conversation data directly, not what's currently on screen.

### Which format should I pick?

| Format | Best for | What stays editable |
|---|---|---|
| **DOCX** | Editing in Word / Google Docs, sharing with non-technical people | Equations (Word's equation editor), tables, headings, formatting |
| **PDF** | Sharing a fixed, printable copy | Selectable & searchable text, sharp math, highlighted code |
| **Markdown** | Putting the chat into notes, a repo, or another tool | Everything — plain text you can paste anywhere |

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

## FAQ & troubleshooting

**Does my chat data get sent anywhere?**
No. The conversation is read from the tab you already have open and rendered inside your browser. Nothing is uploaded — see [SECURITY.md](SECURITY.md).

**Nothing happens when I click Export.**
Make sure you're on a supported chat *conversation* page (not the platform's home/new-chat screen), then reload the tab and try again. The content script attaches on page load.

**A long chat fails partway through.**
Very long conversations (lots of math, dozens of messages) take a while to read. If it drops, reload the tab and retry — the read happens over a keepalive connection built for exactly this, but a fresh page state helps.

**My equation didn't convert to an editable one.**
A small number of exotic LaTeX constructs can't be mapped to Word's equation format. When that happens, Lossless falls back to showing the equation as readable text rather than breaking the document.

**Can I export only part of a chat?**
Not yet — Lossless exports the full conversation. Trimming after export (in Word, or by editing the Markdown) is the workaround for now.

**Which browsers work?**
Any Chromium-based browser: Chrome, Edge, Brave, Arc. It's a Manifest V3 extension.

## Roadmap

- One-click install via the Chrome Web Store
- Selective export (pick a message range)
- More export themes / styling options
- Additional platforms as people ask for them

## Security & privacy

Local-first by design — no telemetry, no external requests, strict CSP, sender-validated messaging, AST validation, filename sanitization, and a MIME allowlist on downloads. See [SECURITY.md](SECURITY.md) for the full model.

## License

Source-available for review. Not licensed for redistribution. See the repository for details.
