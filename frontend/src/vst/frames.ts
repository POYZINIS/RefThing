/**
 * Pictures of plugin editors. A plugin draws its own editor, in the plugin
 * host's process; while its node is on screen the host is asked for a
 * picture of it a few times a second (`GET /api/vst/nodes/{id}/frame`), and
 * the canvas paints the latest one into the node. Only the picture is held
 * here — whether an editor is also sitting live in the app's window is the
 * plugin hook's business (vst/useVst.ts).
 */
import { fetchVstFrame, type VstEditor } from '@/api/client';

/** How often an editor on screen is pictured, and one that is live in the
 *  window (its picture only matters the moment it leaves — and then a new
 *  one is asked for at once, see `refresh`). */
const FRAME_MS = 250;
const LIVE_FRAME_MS = 1000;
/** After a picture couldn't be had (the plugin isn't loaded), try again. */
const RETRY_MS = 2000;
/** Pictures come in a few widths, so a slow zoom doesn't ask for a new size
 *  at every step. */
const WIDTH_STEP = 64;

export type VstPicture = {
  /** The latest picture; null until one has arrived. */
  image: ImageBitmap | null;
  /** The editor's own size; null until the host has said. */
  editor: VstEditor | null;
  /** The editor is in a window of its own: nothing new to show here. */
  windowed: boolean;
  /** Goes up whenever anything above changes. */
  revision: number;
};

type Entry = VstPicture & {
  tag: string | null;
  busy: boolean;
  /** When it may be asked for again. */
  due: number;
  /** Asked to be taken anew while one was being fetched: again at once. */
  stale: boolean;
};

/** The picture width to ask for a body `pixels` physical px across. */
export const frameWidth = (pixels: number) =>
  Math.max(WIDTH_STEP, Math.ceil(pixels / WIDTH_STEP) * WIDTH_STEP);

class VstFrames {
  private readonly entries = new Map<string, Entry>();
  private wanted: ReadonlyMap<string, number> = new Map();
  private readonly listeners = new Set<(id: string) => void>();
  private timer: number | null = null;

  /** The plugins to keep pictured — loaded, their node on screen — and how
   *  wide each picture is needed (physical px). The canvas says so whenever
   *  it draws. */
  want(next: ReadonlyMap<string, number>): void {
    this.wanted = next;
    if (next.size > 0 && this.timer === null) this.tick();
  }

  /** Drop what is held of plugins no longer on the board. */
  retain(ids: ReadonlySet<string>): void {
    for (const [id, entry] of this.entries) {
      if (ids.has(id)) continue;
      entry.image?.close();
      this.entries.delete(id);
    }
  }

  get(id: string): VstPicture | undefined {
    return this.entries.get(id);
  }

  /** The plugins being kept pictured (see `want`). */
  pictured(): Iterable<string> {
    return this.wanted.keys();
  }

  /** Have a picture of a plugin taken now (it just changed). */
  refresh(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.due = 0;
    entry.stale = entry.busy;
    const width = this.wanted.get(id);
    if (!entry.busy && width !== undefined && !document.hidden) void this.ask(id, entry, width);
  }

  /** Called with a plugin's id whenever what is held of it changes. */
  subscribe(listener: (id: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private tick = (): void => {
    this.timer = null;
    if (this.wanted.size === 0) return;
    this.timer = window.setTimeout(this.tick, FRAME_MS / 2);
    if (document.hidden) return;
    const now = performance.now();
    for (const [id, width] of this.wanted) {
      let entry = this.entries.get(id);
      if (!entry) {
        entry = {
          image: null,
          editor: null,
          windowed: false,
          revision: 0,
          tag: null,
          busy: false,
          due: 0,
          stale: false,
        };
        this.entries.set(id, entry);
      }
      if (entry.busy || now < entry.due) continue;
      void this.ask(id, entry, width);
    }
  };

  private async ask(id: string, entry: Entry, width: number): Promise<void> {
    entry.busy = true;
    let wait = FRAME_MS;
    try {
      const answer = await fetchVstFrame(id, width, entry.tag);
      // Forgotten meanwhile (its node left the board).
      if (this.entries.get(id) !== entry) return;
      let changed =
        answer.windowed !== entry.windowed ||
        JSON.stringify(answer.editor) !== JSON.stringify(entry.editor);
      entry.windowed = answer.windowed;
      if (answer.editor) entry.editor = answer.editor;
      if (answer.picture) {
        const image = await createImageBitmap(answer.picture.blob);
        if (this.entries.get(id) !== entry) {
          image.close();
          return;
        }
        entry.image?.close();
        entry.image = image;
        entry.tag = answer.picture.tag;
        changed = true;
      }
      if (answer.editor?.shown) wait = LIVE_FRAME_MS;
      if (changed) {
        entry.revision += 1;
        for (const listener of this.listeners) listener(id);
      }
    } catch {
      // Not loaded (yet), or the host is away: asked again in a while.
      wait = RETRY_MS;
    } finally {
      entry.busy = false;
      entry.due = entry.stale ? 0 : performance.now() + wait;
      entry.stale = false;
    }
  }
}

/** The one set of pictures: the canvas paints from it, the plugin hook
 *  reads editor sizes from it. */
export const vstFrames = new VstFrames();
