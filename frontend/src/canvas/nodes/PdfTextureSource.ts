import { Texture } from 'pixi.js';
import { type PdfInfo, pagePixelBudget, pdfProblem, renderSize, shownPageWidth } from '@/pdf/pages';
import type { TextureSource } from './TextureSource';
import type { SpriteNode } from './types';

type Engine = typeof import('@/pdf/engine');
type PageRender = ReturnType<Engine['renderPage']>;

/** Off-screen PDFs whose last page render is kept (panning back is instant). */
const KEEP_OFFSCREEN = 12;
/** Documents not drawn for this many frames are closed. */
const CLOSE_AFTER_FRAMES = 60 * 30;

type Doc = {
  info: PdfInfo | null;
  error: string | null;
  /** Pages' proportions, as they become known (they may differ). */
  aspects: Map<number, number>;
  asking: Set<number>;
  lastUsed: number;
};

type Render = { key: string; page: number; texture: Texture };

type Entry = {
  /** The page on screen, and the render on its way. */
  shown: Render | null;
  wanted: { key: string; render: PageRender } | null;
  /** The page after (or before) it, made ahead at the same size. */
  ahead: Render | null;
  aheadWanted: { key: string; render: PageRender } | null;
  /** The last turn's direction: what to make ahead. */
  direction: 1 | -1;
  lastUsed: number;
};

/**
 * PDF items' textures: pages rendered by PDF.js (src/pdf/engine.ts — loaded
 * only when a board first shows a PDF) at the size they're shown on screen,
 * stepped so zooming re-renders now and then. While a page renders the
 * previous render stays up; before the first, the canvas draws the item's
 * card (with the reason, when the document can't be opened). The page
 * after the one shown is rendered ahead, so a turn needn't wait.
 */
export class PdfTextureSource implements TextureSource {
  private engine: Engine | null = null;
  private loading: Promise<Engine> | null = null;
  private readonly docs = new Map<string, Doc>();
  private readonly entries = new Map<string, Entry>();
  private readonly budget = pagePixelBudget(
    (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
  );
  private frame = 0;

  constructor(
    private readonly onChange: () => void,
    /** A document's page count and first page's shape, once known. */
    private readonly onInfo: (hash: string, info: PdfInfo) => void = () => undefined,
  ) {}

  /** As {@link page}, `level` being device px per world px. */
  texture(node: SpriteNode, level: string): Texture {
    return this.page(node, Number.parseFloat(level) || 1) ?? Texture.EMPTY;
  }

  /** The page's render, or null while there is none (the caller draws a
   *  card). `devicePx`: device px per world px (zoom × DPR). */
  page(node: SpriteNode, devicePx: number): Texture | null {
    const doc = this.doc(node.blobHash);
    doc.lastUsed = this.frame;
    let entry = this.entries.get(node.id);
    if (!entry) {
      entry = {
        shown: null,
        wanted: null,
        ahead: null,
        aheadWanted: null,
        direction: 1,
        lastUsed: 0,
      };
      this.entries.set(node.id, entry);
    }
    entry.lastUsed = this.frame;
    if (doc.error || !doc.info) return entry.shown?.texture ?? null;

    const page = Math.min(Math.max(1, node.pdf?.page ?? 1), doc.info.pages);
    const aspect = this.aspect(node.blobHash, doc, page);
    const { width } = renderSize(shownPageWidth(node, aspect) * devicePx, aspect, this.budget);
    const key = `${page}|${width}`;

    // A turn to the page made ahead: show it now.
    if (entry.shown?.key !== key && entry.ahead?.key === key) {
      const previous = entry.shown;
      if (previous) entry.direction = page < previous.page ? -1 : 1;
      entry.shown = entry.ahead;
      entry.ahead = null;
      previous?.texture.destroy(true);
      this.drop(entry, 'wanted');
    }
    if (entry.shown?.key !== key && entry.wanted?.key !== key) {
      if (entry.shown) entry.direction = page < entry.shown.page ? -1 : 1;
      this.drop(entry, 'wanted');
      this.request(node, entry, key, page, width, true);
    }
    if (entry.shown?.key === key) this.makeAhead(node, entry, doc, page, width);
    return entry.shown?.texture ?? null;
  }

  /** Why the document can't be shown, if it can't. */
  error(hash: string): string | null {
    return this.docs.get(hash)?.error ?? null;
  }

  /** What is known of a document: its page count and first page's shape. */
  info(hash: string): PdfInfo | null {
    return this.docs.get(hash)?.info ?? null;
  }

  /** Test/debug hook: what a PDF item shows. */
  status(id: string, hash: string): 'card' | `page ${number}` | `error: ${string}` {
    const error = this.error(hash);
    if (error) return `error: ${error}`;
    const shown = this.entries.get(id)?.shown;
    return shown ? `page ${shown.page}` : 'card';
  }

  /** Keep renders for visible PDFs (and a few recent others). */
  retain(ids: ReadonlySet<string>): void {
    const offscreen = [...this.entries.entries()]
      .filter(([id]) => !ids.has(id))
      .sort((a, b) => b[1].lastUsed - a[1].lastUsed);
    for (const [id, entry] of offscreen.slice(KEEP_OFFSCREEN)) {
      this.drop(entry, 'wanted');
      this.drop(entry, 'aheadWanted');
      entry.shown?.texture.destroy(true);
      entry.ahead?.texture.destroy(true);
      this.entries.delete(id);
    }
    // Nothing to wait for off screen.
    for (const [, entry] of offscreen.slice(0, KEEP_OFFSCREEN)) {
      this.drop(entry, 'wanted');
      this.drop(entry, 'aheadWanted');
    }
  }

  tick(): boolean {
    this.frame += 1;
    if (this.frame % 600 === 0 && this.engine) {
      for (const [hash, doc] of this.docs) {
        if (this.frame - doc.lastUsed < CLOSE_AFTER_FRAMES) continue;
        this.engine.close(hash);
        if (!doc.error) this.docs.delete(hash);
      }
    }
    return false;
  }

  dispose(): void {
    this.retain(new Set());
    for (const hash of this.docs.keys()) this.engine?.close(hash);
    this.docs.clear();
  }

  private load(): Promise<Engine> {
    this.loading ??= import('@/pdf/engine').then((engine) => {
      this.engine = engine;
      return engine;
    });
    return this.loading;
  }

  private doc(hash: string): Doc {
    let doc = this.docs.get(hash);
    if (doc) return doc;
    const fresh: Doc = {
      info: null,
      error: null,
      aspects: new Map(),
      asking: new Set(),
      lastUsed: this.frame,
    };
    doc = fresh;
    this.docs.set(hash, fresh);
    this.load()
      .then((engine) => engine.info(hash))
      .then(
        (info) => {
          fresh.info = info;
          fresh.aspects.set(1, info.aspect);
          this.onInfo(hash, info);
        },
        (error: unknown) => {
          fresh.error = pdfProblem(error);
        },
      )
      .finally(() => this.onChange());
    return fresh;
  }

  /** A page's proportions: known, or asked for (the first page's meanwhile). */
  private aspect(hash: string, doc: Doc, page: number): number {
    const known = doc.aspects.get(page);
    if (known) return known;
    if (!doc.asking.has(page) && this.engine) {
      doc.asking.add(page);
      this.engine.pageAspect(hash, page).then(
        (aspect) => {
          doc.aspects.set(page, aspect);
          doc.asking.delete(page);
          this.onChange();
        },
        () => doc.asking.delete(page),
      );
    }
    return doc.info?.aspect ?? 1;
  }

  private makeAhead(node: SpriteNode, entry: Entry, doc: Doc, page: number, width: number): void {
    const pages = doc.info?.pages ?? 1;
    const next = page + entry.direction;
    if (next < 1 || next > pages) return;
    // The neighbour at the width this page is shown (its own shape may
    // differ; it re-renders to fit if so).
    const key = `${next}|${width}`;
    if (entry.ahead?.key === key || entry.aheadWanted?.key === key) return;
    this.drop(entry, 'aheadWanted');
    this.request(node, entry, key, next, width, false);
  }

  private request(
    node: SpriteNode,
    entry: Entry,
    key: string,
    page: number,
    width: number,
    urgent: boolean,
  ): void {
    const engine = this.engine;
    if (!engine) return;
    const render = engine.renderPage(node.blobHash, page, width, urgent);
    const slot = urgent ? 'wanted' : 'aheadWanted';
    entry[slot] = { key, render };
    render.promise.then(
      (bitmap) => {
        if (entry[slot]?.render !== render || this.entries.get(node.id) !== entry) {
          bitmap.close();
          return;
        }
        entry[slot] = null;
        const made = { key, page, texture: Texture.from(bitmap) };
        if (urgent) {
          entry.shown?.texture.destroy(true);
          entry.shown = made;
        } else {
          entry.ahead?.texture.destroy(true);
          entry.ahead = made;
        }
        this.onChange();
      },
      (error: unknown) => {
        if (entry[slot]?.render === render) entry[slot] = null;
        if ((error as { name?: string } | null)?.name === 'AbortError') return;
        if ((error as { name?: string } | null)?.name === 'RenderingCancelledException') return;
        const doc = this.docs.get(node.blobHash);
        if (doc && urgent) doc.error = pdfProblem(error);
        this.onChange();
      },
    );
  }

  private drop(entry: Entry, slot: 'wanted' | 'aheadWanted'): void {
    entry[slot]?.render.cancel();
    entry[slot] = null;
  }
}
