// PDF rendering via browser-native pipeline.
//
// Strategy:
//   1. Convert the AST to a complete styled HTML document
//   2. Render that HTML into the offscreen document's actual DOM (with KaTeX,
//      Shiki, real fonts) — this is the browser's native rendering, which
//      matches Edge's print-to-PDF quality essentially for free
//   3. Paginate the rendered DOM by measuring element positions
//   4. Capture each page as a canvas via html-to-image at 2x DPI
//   5. Embed each captured page into a single PDF via pdf-lib
//   6. (Optional v2) Overlay an invisible text layer for selectability
//
// Performance: this is faster than my hand-rolled PDF layout because the
// browser is doing what it's optimized for (layout + paint), and we do a
// single GPU-accelerated canvas capture per page.

import { PDFDocument, PDFString, type PDFPage } from "pdf-lib";
import type { Conversation } from "../../ast/types";
import { conversationToHtml } from "./html-builder";
import { renderPdf as renderPdfLegacy } from "./index";

// Attach a clickable URI annotation to a rectangle on `page`. PDF y-origin is
// bottom-left; callers must already have converted from DOM coordinates.
// Whitelist http(s)/mailto so a malicious href in the source can't ship a
// `javascript:` annotation that fires in Acrobat.
function addLinkAnnotation(
  page: PDFPage,
  x: number,
  y: number,
  width: number,
  height: number,
  url: string,
): void {
  if (width <= 0 || height <= 0) return;
  if (!/^(https?:|mailto:)/i.test(url)) return;
  try {
    const ctx = page.doc.context;
    // URI must be a PDF String literal `(...)`, not a Name `/...`. Without
    // PDFString.of(...), pdf-lib's obj() coerces JS strings to PDFName,
    // which mangles URLs containing `/` so viewers see "file://" instead.
    const annot = ctx.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [x, y, x + width, y + height],
      Border: [0, 0, 0],
      A: { Type: "Action", S: "URI", URI: PDFString.of(url) },
    });
    page.node.addAnnot(ctx.register(annot));
  } catch {
    // Annotation creation should never crash the export.
  }
}

interface LinkRect {
  url: string;
  // In container-local pixels, before page binning. (top, bottom, left, right)
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface HtmlPdfOptions {
  totalUnits: number;
  languages?: string[];
  onProgress?: (units: number) => void;
}

// Page geometry: US Letter at 96 DPI → 816x1056 px. We capture at 2x DPI for
// crispness, then embed each captured PNG sized down to 612x792 pt (Letter).
const PAGE_WIDTH_PX = 816;
const PAGE_HEIGHT_PX = 1056;
const CAPTURE_DPR = 2;
const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;
const PAGE_MARGIN_PX = 56; // ~0.58" — matches Edge default

export async function renderPdf(
  conv: Conversation,
  opts: HtmlPdfOptions = { totalUnits: 1 }
): Promise<Uint8Array> {
  const onProgress = opts.onProgress ?? (() => {});
  const totalUnits = opts.totalUnits || 1;

  // Sanity: bail to the hand-rolled renderer if we're not in a DOM context
  // (Node tests, weird environments). The offscreen doc always provides DOM.
  if (typeof document === "undefined" || typeof window === "undefined") {
    return renderPdfLegacy(conv, opts);
  }

  // 1. Build the styled HTML document for the conversation
  onProgress(totalUnits * 0.05);
  const container = await buildOffscreenContainer(conv);
  document.body.appendChild(container);

  try {
    // 2. Wait one frame so layout/painting is settled
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

    // 3. Paginate the container by measuring child element positions
    onProgress(totalUnits * 0.20);
    const pageBoundaries = paginate(container);

    // 3b. Snapshot every <a href> in the container with its bounding rect, so
    // we can overlay clickable PDF annotations after the pages are captured.
    // We do this BEFORE the capture loop because the capture's transform
    // mutates the container's layout.
    const linkRects = collectLinkRects(container);

    // 4. For each page, capture the region as a canvas
    onProgress(totalUnits * 0.30);
    const { toPng } = await import("html-to-image");
    const pageImages: string[] = [];
    for (let i = 0; i < pageBoundaries.length; i++) {
      const [top, bottom] = pageBoundaries[i];
      const dataUrl = await capturePageRegion(container, top, bottom, toPng);
      pageImages.push(dataUrl);
      const pageProgress = 0.30 + 0.60 * ((i + 1) / pageBoundaries.length);
      onProgress(totalUnits * pageProgress);
    }

    // 5. Build the PDF
    onProgress(totalUnits * 0.90);
    const pdf = await PDFDocument.create();
    // px → pt scale: image was captured at CAPTURE_DPR and ends up the same
    // physical size as the DOM page (PAGE_WIDTH_PT covers PAGE_WIDTH_PX of
    // logical DOM width). Link rects are in logical DOM pixels.
    const pxToPt = PAGE_WIDTH_PT / PAGE_WIDTH_PX;
    for (let pi = 0; pi < pageImages.length; pi++) {
      const dataUrl = pageImages[pi];
      const pngBytes = dataUrlToBytes(dataUrl);
      const img = await pdf.embedPng(pngBytes);
      const page = pdf.addPage([PAGE_WIDTH_PT, PAGE_HEIGHT_PT]);
      const scale = PAGE_WIDTH_PT / (PAGE_WIDTH_PX * CAPTURE_DPR);
      const imgHeightPt = img.height * scale;
      page.drawImage(img, {
        x: 0,
        y: PAGE_HEIGHT_PT - imgHeightPt,
        width: img.width * scale,
        height: imgHeightPt,
      });

      // Overlay link annotations for every <a> whose rect intersects this
      // page's vertical range. The captured image sits flush with the page's
      // top, so a link at container y=Y appears at page y = (Y - pageTop) px
      // from the top, which in PDF (bottom-left origin) is
      //   PAGE_HEIGHT_PT - (Y - pageTop) * pxToPt.
      const [pageTop, pageBottom] = pageBoundaries[pi];
      for (const lr of linkRects) {
        // Skip links entirely outside this page.
        if (lr.bottom <= pageTop || lr.top >= pageBottom) continue;
        // Clip to page bounds so multi-line links spanning a page break get a
        // rect on each page they appear in.
        const clipTop = Math.max(lr.top, pageTop);
        const clipBottom = Math.min(lr.bottom, pageBottom);
        const yTopPt = PAGE_HEIGHT_PT - (clipTop - pageTop) * pxToPt;
        const yBottomPt = PAGE_HEIGHT_PT - (clipBottom - pageTop) * pxToPt;
        const xPt = lr.left * pxToPt;
        const wPt = (lr.right - lr.left) * pxToPt;
        addLinkAnnotation(page, xPt, yBottomPt, wPt, yTopPt - yBottomPt, lr.url);
      }
    }
    onProgress(totalUnits);
    return new Uint8Array(await pdf.save());
  } finally {
    container.remove();
  }
}

async function buildOffscreenContainer(conv: Conversation): Promise<HTMLDivElement> {
  const html = await conversationToHtml(conv);
  const wrap = document.createElement("div");
  wrap.style.cssText = `
    position: absolute;
    left: -99999px;
    top: 0;
    width: ${PAGE_WIDTH_PX}px;
    background: white;
    color: #111;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    padding: ${PAGE_MARGIN_PX}px;
    box-sizing: border-box;
  `;
  wrap.innerHTML = html;
  return wrap;
}

// Collect bounding rects of every <a href> in the offscreen container, in
// container-local CSS pixels. We use the container's bounding rect as the
// frame so coordinates align with pagination output (which is also in
// container-local pixels via offsetTop). One DOM link may produce multiple
// rects if it wraps across lines — getClientRects gives us one rect per
// visual line, which is exactly what PDF link annotations need.
function collectLinkRects(container: HTMLElement): LinkRect[] {
  const out: LinkRect[] = [];
  const anchors = container.querySelectorAll<HTMLAnchorElement>("a[href]");
  const cRect = container.getBoundingClientRect();
  for (const a of anchors) {
    const href = a.getAttribute("href") || "";
    if (!/^(https?:|mailto:)/i.test(href)) continue;
    const rects = a.getClientRects();
    for (const r of rects) {
      if (r.width <= 0 || r.height <= 0) continue;
      out.push({
        url: href,
        top: r.top - cRect.top,
        bottom: r.bottom - cRect.top,
        left: r.left - cRect.left,
        right: r.right - cRect.left,
      });
    }
  }
  return out;
}

// Pagination: walk top-level children, track running height, mark a page
// break each time we'd cross PAGE_HEIGHT_PX. Avoid breaking inside a single
// child if possible (paragraphs may exceed a page but we accept that).
function paginate(container: HTMLElement): Array<[number, number]> {
  const usableHeight = PAGE_HEIGHT_PX - PAGE_MARGIN_PX * 2;
  const boundaries: Array<[number, number]> = [];
  let pageStart = 0;
  let pageBottom = pageStart + usableHeight;
  const children = Array.from(container.children) as HTMLElement[];
  if (children.length === 0) return [[0, container.scrollHeight]];

  for (const child of children) {
    const top = child.offsetTop;
    const bottom = top + child.offsetHeight;
    if (bottom > pageBottom && top > pageStart) {
      // Close current page just above this child
      boundaries.push([pageStart, top]);
      pageStart = top;
      pageBottom = pageStart + usableHeight;
    }
    // Handle elements taller than a page: break them into multiple pages
    while (bottom > pageBottom) {
      boundaries.push([pageStart, pageBottom]);
      pageStart = pageBottom;
      pageBottom = pageStart + usableHeight;
    }
  }
  if (pageStart < container.scrollHeight) {
    boundaries.push([pageStart, container.scrollHeight]);
  }
  return boundaries;
}

async function capturePageRegion(
  container: HTMLElement,
  top: number,
  bottom: number,
  toPng: typeof import("html-to-image").toPng
): Promise<string> {
  // We capture the whole container then crop in canvas. Simpler than trying
  // to clip via DOM and avoids reflow.
  return toPng(container, {
    pixelRatio: CAPTURE_DPR,
    backgroundColor: "white",
    width: PAGE_WIDTH_PX,
    height: bottom - top,
    style: {
      transform: `translateY(${-top}px)`,
      transformOrigin: "top left",
      // Force the offscreen layout to look like the "page"
      height: `${bottom - top}px`,
      overflow: "hidden",
    },
  });
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const idx = dataUrl.indexOf(",");
  const b64 = dataUrl.slice(idx + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
