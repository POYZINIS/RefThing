/**
 * Plugins' editors, live in the app. A plugin draws its editor in the plugin
 * host's process; here every plugin on screen is given its place — where its
 * editor is in its node (`PUT /api/vst/nodes/{id}/place`). The host does the
 * rest: the moment the pointer is over that place it lays the editor's own
 * window there, and it takes it away when the pointer has left. So a plugin
 * is used by pointing at it, with the plugin's own mouse and keyboard
 * handling and nothing of the app's in between; everywhere else — the node's
 * header strip included — the board's controls are what they always are.
 *
 * The plugin is asked to draw its editor the size its node has on screen
 * (as a host asks for a denser screen), so this works at any zoom a plugin
 * can be used at; one that only draws at its own size is live only there.
 *
 * Two things on an editor stay the board's — its camera would otherwise be
 * out of reach wherever a plugin fills the window: a press of a button the
 * bindings give to the camera (`boardButtons`), and a turn of the wheel the
 * plugin does nothing with. The host hands both on to the page, which takes
 * them as it would anywhere else.
 *
 * The window is not part of the page, so it can't follow the board as the
 * page draws. A plugin loses its place the moment that place changes (the
 * camera moves, the node is dragged, the app's window is resized) — the
 * node's picture of it is what shows meanwhile — and gets it back once it
 * has stood still. Wherever the page has something of its own over the
 * editor (vst/overlap.ts), or the board another node, the editor is cut
 * away.
 *
 * The host keeps a place only while it is asked to: each is sent again
 * every second, and an editor nobody asks for parks itself (so none is left
 * over the app by a page that was reloaded or is stuck).
 */
import { parkVstEditor, placeVstEditor, type VstEditor, type VstPlacement } from '@/api/client';
import { usableAt } from './items';
import { coveredParts, intersect, type Rect } from './overlap';

/** A plugin gets its place once that hasn't changed for this long. */
const SETTLE_MS = 140;
/** What lies over an editor is looked at again this often (and at once
 *  after any press or key in the page, and whenever the page's chrome
 *  changes). */
const RECHECK_MS = 400;
/** The host is told of a place again this often (it lets go of one it
 *  hasn't been asked for in three seconds). */
const KEEP_MS = 1000;
/** After the host couldn't give a place, it is asked again this much later;
 *  sooner when the plugin was only still taking its new size. */
const RETRY_MS = 1000;
const PENDING_MS = 120;
/** …and only when this much of it is on the board, px each way. */
const MIN_SHOWN = 24;
/** The most parts of an editor that may be cut away (the server's limit). */
const MAX_HOLES = 64;

export type LiveTarget = {
  /** Where the editor is in the node right now, client px. */
  rect: Rect;
  editor: VstEditor;
  /** The part of the page the board shows in, client px. */
  board: Rect;
};

export type LiveDeps = {
  /** The plugins that could be used right now: loaded, their node on screen. */
  wanted: () => Iterable<string>;
  /** The node as it is drawn this frame; null: not there to use (its node
   *  is turned, its editor in its own window or not yet known). */
  target: (id: string) => LiveTarget | null;
  /** What the board paints over the node — other nodes — client px. */
  above: (id: string) => Rect[];
  /** Is this element the board, or something that belongs on it? */
  isBoard: (element: Element) => boolean;
  /** The mouse buttons that are the board's wherever they are pressed (the
   *  bindings' camera buttons), as bits: 1 left, 2 middle, 4 right. */
  boardButtons: () => number;
};

const physical = (rect: Rect, ratio: number): [number, number, number, number] => {
  const left = Math.floor(rect.x * ratio);
  const top = Math.floor(rect.y * ratio);
  return [
    left,
    top,
    Math.ceil((rect.x + rect.width) * ratio) - left,
    Math.ceil((rect.y + rect.height) * ratio) - top,
  ];
};

/** What is known of one plugin's place. */
type Place = {
  /** Where its editor would go, as of the last frame, and since when. */
  at: string;
  since: number;
  /** The host has it. */
  placed: boolean;
  asking: boolean;
  /** The placement the host last took, and when. */
  sent: string;
  sentAt: number;
  checkedAt: number;
  retryAt: number;
  /** The plugin wouldn't draw its editor at another size. */
  fixed: boolean;
};

const nothing = () => undefined;

export class VstLive {
  private readonly places = new Map<string, Place>();
  private running = false;
  private frame = 0;
  private observer: MutationObserver | null = null;
  /** The plugin host (or the server) is an older one that can't do this. */
  private unsupported = false;

  constructor(private readonly deps: LiveDeps) {}

  /** Keep every plugin on screen ready under the pointer. */
  start(): void {
    if (this.running) return;
    this.running = true;
    for (const type of ['pointerdown', 'pointerup', 'keydown', 'contextmenu'] as const) {
      window.addEventListener(type, this.poke, true);
    }
    window.addEventListener('pagehide', this.stop);
    // The page's own chrome coming and going (a toast, a menu, a panel).
    this.observer = new MutationObserver((changes) => {
      if (changes.some((change) => !this.onBoard(change.target))) this.poke();
    });
    this.observer.observe(document.body, { childList: true, subtree: true });
    this.frame = requestAnimationFrame(this.step);
  }

  /** Every editor out of the app's window (the board closed, the page is
   *  going). */
  readonly stop = (): void => {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.frame);
    for (const type of ['pointerdown', 'pointerup', 'keydown', 'contextmenu'] as const) {
      window.removeEventListener(type, this.poke, true);
    }
    window.removeEventListener('pagehide', this.stop);
    this.observer?.disconnect();
    this.observer = null;
    for (const id of [...this.places.keys()]) this.drop(id);
  };

  /** Something on the page may now lie over an editor (a menu opened):
   *  look again — now, and once more when it has had time to appear. */
  readonly poke = (): void => {
    for (const place of this.places.values()) place.checkedAt = 0;
    window.setTimeout(() => {
      for (const place of this.places.values()) place.checkedAt = 0;
    }, 160);
  };

  /** A plugin's editor is no longer wanted in the app (it went into a
   *  window of its own). */
  release(id: string): void {
    this.drop(id);
  }

  private onBoard(node: Node): boolean {
    const element = node instanceof Element ? node : node.parentElement;
    return element !== null && element !== document.body && this.deps.isBoard(element);
  }

  /** Out of the app's window (its picture shows instead). */
  private take(id: string, place: Place): void {
    if (!place.placed && !place.asking) return;
    place.placed = false;
    place.sent = '';
    void parkVstEditor(id).catch(nothing);
  }

  private drop(id: string): void {
    const place = this.places.get(id);
    if (!place) return;
    this.take(id, place);
    this.places.delete(id);
  }

  private readonly step = (): void => {
    if (!this.running) return;
    this.frame = requestAnimationFrame(this.step);
    const wanted = new Set(this.deps.wanted());
    for (const id of [...this.places.keys()]) if (!wanted.has(id)) this.drop(id);
    if (this.unsupported) return;
    const now = performance.now();
    for (const id of wanted) {
      const target = this.deps.target(id);
      if (!target) {
        this.drop(id);
        continue;
      }
      let place = this.places.get(id);
      if (!place) {
        place = {
          at: '',
          since: now,
          placed: false,
          asking: false,
          sent: '',
          sentAt: 0,
          checkedAt: 0,
          retryAt: 0,
          fixed: false,
        };
        this.places.set(id, place);
      }
      this.keep(id, place, target, now);
    }
  };

  private keep(id: string, place: Place, target: LiveTarget, now: number): void {
    const { rect, editor, board } = target;
    const ratio = window.devicePixelRatio;
    const x = Math.round(rect.x * ratio);
    const y = Math.round(rect.y * ratio);
    const width = Math.round(rect.width * ratio);
    const height = Math.round(rect.height * ratio);
    const at = `${x},${y},${width},${height}`;
    if (at !== place.at) {
      // Its place changed: out of the window at once, back when it is still.
      place.at = at;
      place.since = now;
      this.take(id, place);
      return;
    }
    if (now - place.since < SETTLE_MS || document.hidden) return;
    if (place.asking || now < place.retryAt) return;
    if (place.placed && now - place.checkedAt < RECHECK_MS) return;
    place.checkedAt = now;
    const shown = intersect(rect, board);
    const fixed = place.fixed || editor.fixed;
    if (
      !shown ||
      shown.width < MIN_SHOWN ||
      shown.height < MIN_SHOWN ||
      !usableAt(width, editor.w * editor.scale, fixed) ||
      !usableAt(height, editor.h * editor.scale, fixed)
    ) {
      this.take(id, place);
      return;
    }
    const holes = [...coveredParts(shown, this.deps.isBoard), ...this.deps.above(id)]
      .map((hole) => intersect(hole, shown))
      .filter((hole): hole is Rect => hole !== null);
    if (holes.length > MAX_HOLES) {
      // Too much lies over it to cut round: a picture, until that changes.
      this.take(id, place);
      place.retryAt = now + RETRY_MS;
      return;
    }
    const placement: VstPlacement = {
      x,
      y,
      width,
      height,
      visible: physical(board, ratio),
      holes: holes.map((hole) => physical(hole, ratio)),
      board_buttons: this.deps.boardButtons(),
    };
    const signature = JSON.stringify(placement);
    if (place.placed && signature === place.sent && now - place.sentAt < KEEP_MS) return;
    place.asking = true;
    place.sentAt = now;
    placeVstEditor(id, placement)
      .then((reply) => {
        place.asking = false;
        if (reply.unsupported || (reply.pending === undefined && !reply.windowed)) {
          // An older host puts an editor up the moment it is placed, and
          // never takes it away by itself: not used for this.
          this.unsupported = true;
          for (const other of [...this.places.keys()]) this.drop(other);
          if (reply.placed) void parkVstEditor(id).catch(nothing);
          return;
        }
        // Gone, or moved on, while the host was being asked.
        if (this.places.get(id) !== place || place.at !== at) {
          if (reply.placed) void parkVstEditor(id).catch(nothing);
          place.placed = false;
          place.sent = '';
          return;
        }
        place.placed = reply.placed;
        place.sent = signature;
        if (reply.fixed) place.fixed = true;
        if (!reply.placed) {
          place.retryAt = performance.now() + (reply.pending ? PENDING_MS : RETRY_MS);
        }
      })
      .catch(() => {
        place.asking = false;
        place.placed = false;
        place.sent = '';
        place.retryAt = performance.now() + RETRY_MS * 2;
      });
  }
}
