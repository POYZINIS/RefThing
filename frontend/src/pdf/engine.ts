import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  PDFWorker,
} from 'pdfjs-dist';
import { blobUrl } from '@/api/client';
import type { PdfInfo } from './pages';
import workerUrl from './parser.worker?worker&url';

/**
 * PDF.js, for the board: loaded only when a board first shows a PDF item.
 * A stripped-down PDFThing — one parser thread shared by every document,
 * documents read in the ranges their pages need (the server answers ranges
 * of a blob), pages painted one at a time on this thread in short slices
 * (PDF.js paces a render by animation frames), into canvases the board
 * turns into textures.
 */

GlobalWorkerOptions.workerSrc = workerUrl;

/** PDF.js's own fonts, character maps, colour profiles and image decoders,
 *  served with the app (vite.config.ts): nothing is fetched from the web. */
const assets = new URL('/pdfjs/', document.baseURI).href;
/** Read a document in pieces this size. */
const CHUNK = 256 * 1024;
/** Documents kept open (their parsed structure and fonts). */
const OPEN_DOCUMENTS = 8;
/** Pages per document whose drawing instructions are kept (a re-render at
 *  another size only has to repaint). */
const HOT_PAGES = 4;

type Open = {
  task: PDFDocumentLoadingTask;
  pdf: Promise<PDFDocumentProxy>;
  hot: Map<number, PDFPageProxy>;
  used: number;
};

let parser: PDFWorker | null = null;
const documents = new Map<string, Open>();
let clock = 0;

function parserThread(): PDFWorker {
  if (!parser || parser.destroyed) parser = new PDFWorker();
  return parser;
}

function open(hash: string): Open {
  clock += 1;
  const known = documents.get(hash);
  if (known) {
    known.used = clock;
    return known;
  }
  const task = getDocument({
    url: blobUrl(hash, 'full'),
    rangeChunkSize: CHUNK,
    // Read only what the pages on screen need, however large the file is.
    disableAutoFetch: true,
    disableStream: true,
    worker: parserThread(),
    // Painted in memory: the GPU is left to the board.
    enableHWA: false,
    cMapUrl: `${assets}cmaps/`,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
    iccUrl: `${assets}iccs/`,
    useWorkerFetch: true,
    // Pages only: no XFA forms (and a document's own scripts never run —
    // PDF.js's scripting sandbox is not loaded).
    enableXfa: false,
  });
  const entry: Open = { task, pdf: task.promise, hot: new Map(), used: clock };
  documents.set(hash, entry);
  // A document that can't be opened isn't kept: the next ask tries again.
  entry.pdf.catch(() => {
    if (documents.get(hash) === entry) documents.delete(hash);
  });
  while (documents.size > OPEN_DOCUMENTS) {
    const [oldest] = [...documents.entries()].sort((a, b) => a[1].used - b[1].used);
    if (!oldest) break;
    documents.delete(oldest[0]);
    void oldest[1].task.destroy();
  }
  return entry;
}

async function page(entry: Open, number: number): Promise<PDFPageProxy> {
  const pdf = await entry.pdf;
  const known = entry.hot.get(number);
  const proxy = known ?? (await pdf.getPage(Math.min(Math.max(1, number), pdf.numPages)));
  entry.hot.delete(number);
  entry.hot.set(number, proxy);
  for (const [stale, old] of entry.hot) {
    if (entry.hot.size <= HOT_PAGES) break;
    entry.hot.delete(stale);
    old.cleanup();
  }
  return proxy;
}

/** A document's page count and its first page's proportions. */
export async function info(hash: string): Promise<PdfInfo> {
  const entry = open(hash);
  const pdf = await entry.pdf;
  const first = await page(entry, 1);
  const viewport = first.getViewport({ scale: 1 });
  return { pages: pdf.numPages, aspect: viewport.width / viewport.height };
}

/** One page's proportions (pages of one document may differ). */
export async function pageAspect(hash: string, number: number): Promise<number> {
  const viewport = (await page(open(hash), number)).getViewport({ scale: 1 });
  return viewport.width / viewport.height;
}

export type PageRender = { promise: Promise<ImageBitmap>; cancel: () => void };

type Job = {
  run: () => Promise<void>;
  cancelled: boolean;
  /** On screen now (else made ahead). */
  urgent: boolean;
};
const queue: Job[] = [];
let running = false;

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (!job.cancelled) await job.run();
    }
  } finally {
    running = false;
  }
}

/**
 * Paint one page `width` px across (its height follows its proportions), on
 * white. Renders wait their turn — one at a time; `urgent` ones (what is on
 * screen) go before ones made ahead (the next page). Cancelling drops a
 * waiting render and stops a running one.
 */
export function renderPage(hash: string, number: number, width: number, urgent = true): PageRender {
  let cancelTask: (() => void) | null = null;
  let resolve!: (bitmap: ImageBitmap) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<ImageBitmap>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const job: Job = {
    cancelled: false,
    urgent,
    run: async () => {
      try {
        const proxy = await page(open(hash), number);
        if (job.cancelled) throw cancelled();
        const natural = proxy.getViewport({ scale: 1 });
        const scale = width / natural.width;
        const viewport = proxy.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        try {
          const task = proxy.render({ canvas, viewport, background: '#ffffff' });
          cancelTask = () => task.cancel();
          await task.promise;
          const bitmap = await createImageBitmap(canvas);
          if (job.cancelled) bitmap.close();
          else resolve(bitmap);
        } finally {
          cancelTask = null;
          // Its pixels are in the bitmap now (or not wanted).
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch (error) {
        reject(error);
      }
    },
  };
  // Behind the other urgent ones, before anything made ahead.
  const ahead = urgent ? queue.findIndex((waiting) => !waiting.urgent) : -1;
  queue.splice(ahead < 0 ? queue.length : ahead, 0, job);
  void pump();
  return {
    promise,
    cancel: () => {
      if (job.cancelled) return;
      job.cancelled = true;
      cancelTask?.();
      reject(cancelled());
    },
  };
}

const cancelled = () => new DOMException('Page no longer wanted', 'AbortError');

/** Let go of a document no longer on the board's screen for a while. */
export function close(hash: string): void {
  const entry = documents.get(hash);
  if (!entry) return;
  documents.delete(hash);
  void entry.task.destroy();
}
