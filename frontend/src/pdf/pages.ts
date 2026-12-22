/**
 * PDF items: the pure parts — which page an item shows, how large a page is
 * rendered, the shape of the box, and why a document can't be shown. The
 * engine (engine.ts, loaded only when a board first shows a PDF) does the
 * rendering; the canvas (PdfTextureSource) asks it for pages.
 */

export const PDF_MIME = 'application/pdf';

/** Item metadata `pdf`: the page on show (1-based) and the first page's
 *  proportions, recorded once the box has been fitted to them. */
export type PdfState = { page: number; aspect: number | null };

/** What the engine learns on opening a document. */
export type PdfInfo = { pages: number; aspect: number };

/** Smallest page render worth making, device px across. */
export const MIN_RENDER_PX = 64;
/** Longest edge of a page render (a texture's limit, with room to spare). */
export const MAX_RENDER_EDGE = 8192;

export function pdfState(metadata: Record<string, unknown> | null | undefined): PdfState {
  const raw = metadata?.pdf;
  const pdf = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const page = typeof pdf.page === 'number' && Number.isFinite(pdf.page) ? pdf.page : 1;
  const aspect =
    typeof pdf.aspect === 'number' && Number.isFinite(pdf.aspect) && pdf.aspect > 0
      ? pdf.aspect
      : null;
  return { page: Math.max(1, Math.round(page)), aspect };
}

/** `page` moved by `delta`, kept within the document (its page count
 *  unknown yet: only kept above 0). */
export function turnPage(page: number, delta: number, pages: number | null): number {
  const next = Math.max(1, page + delta);
  return pages ? Math.min(pages, next) : next;
}

/** The page shown within the item's box: the page keeps its proportions,
 *  fitted inside (a page of another shape than the first is letterboxed on
 *  paper). World px across. */
export function shownPageWidth(box: { width: number; height: number }, aspect: number): number {
  return Math.min(box.width, box.height * aspect);
}

/**
 * The size to render a page at for a page shown `shownPx` device pixels
 * across: rounded up to a step of √2, so that zooming re-renders now and
 * then rather than every frame, and a page is never drawn from fewer
 * pixels than it covers. Capped at `maxPixels` in all (memory) and at
 * {@link MAX_RENDER_EDGE} on a side.
 */
export function renderSize(
  shownPx: number,
  aspect: number,
  maxPixels: number,
): { width: number; height: number } {
  const safeAspect = aspect > 0 && Number.isFinite(aspect) ? aspect : 1;
  const wanted = Math.max(MIN_RENDER_PX, shownPx);
  const width = Math.round(2 ** (Math.ceil(Math.log2(wanted) * 2 - 1e-9) / 2));
  const height = width / safeAspect;
  const scale = Math.min(
    1,
    Math.sqrt(maxPixels / (width * height)),
    MAX_RENDER_EDGE / Math.max(width, height),
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/** Pixels a page render may hold, by how much memory the machine has (as
 *  PDFThing: 8 megapixels with room, 3 on a small machine, else 5). */
export function pagePixelBudget(deviceMemory: number | undefined): number {
  if (deviceMemory === undefined) return 5e6;
  if (deviceMemory >= 8) return 8e6;
  if (deviceMemory <= 4) return 3e6;
  return 5e6;
}

/**
 * The item's box fitted to the first page's proportions, once: its centre
 * and its longest edge kept. Null when it already has them (within 1%).
 */
export function fittedBox(
  box: { x: number; y: number; width: number; height: number },
  aspect: number,
): { x: number; y: number; width: number; height: number } | null {
  if (!(aspect > 0) || !(box.width > 0) || !(box.height > 0)) return null;
  if (Math.abs(box.width / box.height / aspect - 1) < 0.01) return null;
  const long = Math.max(box.width, box.height);
  const width = aspect >= 1 ? long : long * aspect;
  const height = aspect >= 1 ? long / aspect : long;
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  };
}

/** Why a document can't be shown, in a word or two (the card's second
 *  line: "Can't open · …"). Takes PDF.js's error names. */
export function pdfProblem(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'PasswordException') return 'password-protected';
  if (name === 'InvalidPDFException') return 'damaged';
  if (name === 'MissingPDFException' || name === 'ResponseException') return 'file missing';
  return 'unreadable';
}

/** "3 / 12" (the page count still unknown: "3"). */
export function pageLabel(page: number, pages: number | null): string {
  return pages ? `${page} / ${pages}` : String(page);
}
