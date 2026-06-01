# Security & Privacy

Lossless is built local-first. This file documents the security model — useful for
end users, store reviewers, and anyone auditing the extension.

## What leaves your browser

**Nothing.** No telemetry. No analytics. No external requests.

The only network calls Lossless makes are to the chat platform you're already on —
e.g. `chatgpt.com/backend-api/conversation/{id}` — that platform's own backend,
requested from a tab you already have open, using cookies that are already there.
This is the same data your browser already has on screen. Other adapters (Claude,
Gemini, Grok, Perplexity, DeepSeek) read the conversation the same way: same-origin
only, no third party.

Downloaded files are written to your browser's normal download folder via
`chrome.downloads`. They never leave your machine.

## Permissions explained

| Permission | Why |
|---|---|
| `downloads` | To save the exported file via `chrome.downloads.download` |
| `activeTab` | To message the content script in your active chat tab |
| `storage` | Reserved for future user-preference persistence (not used yet) |
| `host_permissions` (the 6 chat origins) | So the service worker may fetch image bytes for embedded images on the chat you're exporting. Same-origin only — never to third parties. |
| `offscreen` | To run the DOCX/PDF renderers, which need DOM and Blob APIs unavailable in a service worker. |

There is **no** `<all_urls>` permission. There is **no** `tabs` permission for cross-tab snooping. There is **no** scripting permission for code-injection outside the declared content scripts.

## Defense-in-depth measures

1. **Strict Content Security Policy.**
   `script-src 'self' 'wasm-unsafe-eval'; object-src 'self';` — no remote code, no `eval`, no inline scripts. WASM is permitted only for client-side syntax highlighting.

2. **Sender validation on every message handler.**
   Both the service worker and content scripts reject `chrome.runtime.onMessage` payloads whose `sender.id` does not match this extension's runtime id.

3. **AST shape validation.**
   The service worker validates the conversation structure before passing it to a renderer. Hard caps: 5,000 messages per export, ~20MB of text per export.

4. **Filename sanitization.**
   All filenames are stripped of control chars, shell metacharacters, path separators, leading dots, trailing dots/spaces, and Windows reserved device names. Length is capped at 200 chars. Empty strings fall back to `"chat"`.

5. **MIME allowlist for downloads.**
   The service worker refuses to write a file with a MIME type that isn't in the closed allowlist (`text/markdown`, `text/plain`, `application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`).

6. **Web-accessible resources scoped to chat origins only.**
   Bundled fonts are exposed only to the six supported chat origins — not the wider web.

7. **No `innerHTML` / `outerHTML` / `dangerouslySetInnerHTML` / `{@html}`.**
   The popup uses Svelte's default escaped interpolation throughout.

8. **No `eval`, no `Function()`, no `<script>` injection.**

9. **Tested dependency tree.**
   All transitive dependencies are pinned (`overrides` in package.json forces a patched rollup to address CVE-2026-27606, even though the underlying advisory describes a build-time-only issue that does not affect the shipped runtime).

## Reporting a security issue

If you find an issue, please open a GitHub issue marked **security** or email the maintainer privately. Do not publish exploit details until a fix has shipped.
