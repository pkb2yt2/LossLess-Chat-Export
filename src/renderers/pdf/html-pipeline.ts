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

import { PDFDocument } from "pdf-lib";
import type { Conversation } from "../../ast/types";
import { conversationToHtml } from "./html-builder";
import { renderPdf as renderPdfLegacy } from "./index";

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
    for (const dataUrl of pageImages) {
      const pngBytes = dataUrlToBytes(dataUrl);
      const img = await pdf.embedPng(pngBytes);
      const page = pdf.addPage([PAGE_WIDTH_PT, PAGE_HEIGHT_PT]);
      // Scale image down from capture px → PDF pt (1 pt = 1/72 in, 1 px = 1/96 in)
      const scale = PAGE_WIDTH_PT / (PAGE_WIDTH_PX * CAPTURE_DPR);
      page.drawImage(img, {
        x: 0,
        y: PAGE_HEIGHT_PT - img.height * scale,
        width: img.width * scale,
        height: img.height * scale,
      });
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
