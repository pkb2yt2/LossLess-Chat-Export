# Lossless

**Editable AI chat exports. Every detail preserved.**

A browser extension that exports your ChatGPT (Claude and Gemini coming soon) conversations to **DOCX**, **PDF**, and **Markdown** — with **everything still editable**:

- Math equations open in Word's equation editor (real OMML, not images)
- Code blocks are copyable colored text (not screenshots)
- Tables are real Word tables (not images)
- Images are embedded natively
- All processing happens **locally in your browser** — no servers, no telemetry

## Differentiator

Every other AI-chat exporter rasterizes math, code, and diagrams into PNG images. Lossless doesn't. Equations stay editable. Code stays copyable. Tables stay structured. Diagrams stay vector.

## Tech stack

- **TypeScript + Svelte 5** (popup UI)
- **Vite + @crxjs/vite-plugin** (MV3 build)
- **docx** (DOCX generation)
- **pdf-lib** (PDF generation with embedded fonts → searchable text)
- **Temml + mathml2omml** (LaTeX → MathML → OMML, editable equations in Word)
- **KaTeX** (LaTeX rendering for PDF)
- **Shiki** (code tokenization → colored runs)

All dependencies bundled in the extension. **Zero external installs required for the user.**

## Development

```bash
npm install
npm run dev      # HMR for popup; rebuilds content scripts on change
npm run build    # production build → dist/
```

Then load `dist/` as an unpacked extension in Chrome.

## Architecture

```
Content script (per-platform adapter)
   ↓ scrapes/fetches → normalized AST
Service worker (background)
   ↓ orchestrates export
Renderer (Markdown | DOCX | PDF)
   ↓ chrome.downloads
File on disk
```

## License

Source-available for personal review. Not open-source licensed.
