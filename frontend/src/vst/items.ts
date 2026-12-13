/**
 * Plugin items (pure, unit-tested): a VST plugin on the board is an item
 * with no blob. Its metadata says which plugin it is and where its sound
 * goes, merge-patched like any item's:
 * - `vst`:       `{ uid, name, vendor, instrument }` — the plugin, by the id
 *                the host's own scan gave it (never a file path);
 * - `vst_to`:    the item its output is cabled to (absent: nothing);
 * - `vst_state`: the plugin's own settings, a blob the server keeps (only
 *                the server writes it);
 * - `vst_view`:  `{ w, h }` — the size of the plugin's own editor, once the
 *                plugin host has shown it. The node then is a strip (name,
 *                status, ports) over the editor, which the plugin draws.
 * They're created with `restore_item` ops, like the colour tools, so adding
 * a plugin and every cable are undo steps.
 *
 * The node workflow is deliberately small: an instrument has an output, an
 * effect an input and an output, an output carries one cable, and whatever
 * isn't cabled into another plugin plays to the audio device.
 */
import type { Item } from '@/api/client';

export const VST_TYPE = 'vst';

/** A plugin card's size at arrival, screen px — and the space its face is
 *  drawn in while its editor's size isn't known: a card of any size shows
 *  the same face, scaled to it. */
export const VST_CARD = { width: 220, height: 84 };

/** The strip over a plugin's editor, in card px: name, status and ports.
 *  (Whole device pixels at every usual screen scale — 1, 1.25, 1.5, 1.75,
 *  2 — so the editor under it starts on one.) */
export const VST_HEADER = 40;

/** Port geometry, in the card's own px (see {@link VST_CARD}). */
export const PORT_INSET = 15;
export const PORT_RADIUS = 5.5;
/** How far from a port's centre a press still takes it. */
const PORT_REACH = 13;

export type VstInfo = { uid: string; name: string; vendor: string; instrument: boolean };

/** The size of a plugin's own editor, in its logical px (one is a card px). */
export type VstView = { w: number; h: number };
const VIEW_MAX = 8192;

/** A plugin item's editor size (validated; null when none is known). */
export function vstView(metadata: Record<string, unknown>): VstView | null {
  const raw = metadata.vst_view;
  if (typeof raw !== 'object' || raw === null) return null;
  const { w, h } = raw as Record<string, unknown>;
  const whole = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= VIEW_MAX;
  return whole(w) && whole(h) ? { w: Math.round(w), h: Math.round(h) } : null;
}

/**
 * What a plugin node shows, in card px: the card alone ({@link VST_CARD})
 * while the editor's size isn't known, and from then on a header strip with
 * the editor under it (`body`: where the plugin's own picture goes).
 */
export type VstFace = {
  width: number;
  height: number;
  /** The height of the part with the name and the ports. */
  header: number;
  body: { x: number; y: number; width: number; height: number } | null;
};

export function vstFace(view: VstView | null | undefined): VstFace {
  if (!view) return { ...VST_CARD, header: VST_CARD.height, body: null };
  // An editor narrower than the card sits in the middle of it.
  const width = Math.max(view.w, VST_CARD.width);
  return {
    width,
    height: VST_HEADER + view.h,
    header: VST_HEADER,
    body: { x: (width - view.w) / 2, y: VST_HEADER, width: view.w, height: view.h },
  };
}

/** What the server says became of a plugin (`PUT /api/vst/graph`). */
export type VstStatusName =
  | 'loaded'
  | 'missing'
  | 'failed'
  | 'over_limit'
  | 'crashed'
  | 'stopped'
  | 'unavailable';

export type VstNodeStatus = {
  id: string;
  status: VstStatusName;
  name?: string;
  instrument?: boolean;
  inputs?: number;
  outputs?: number;
  /** The plugin draws its own window (otherwise ours stands in). */
  editor?: boolean;
  /** Its window is open. */
  open?: boolean;
  error?: string;
};

type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number; rotation: number };
/** A plugin node's box, and the editor size its face follows. */
type PluginBox = Box & { vst?: { view?: VstView | null } };

// The same shape the server accepts (services/vst.rs `plugin_uid`).
const UID = /^[A-Za-z0-9_-]{1,96}$/;
const text = (value: unknown, fallback: string) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : fallback;

/** A plugin item's plugin (validated; null when it names none). */
export function vstInfo(metadata: Record<string, unknown>): VstInfo | null {
  const raw = metadata.vst;
  if (typeof raw !== 'object' || raw === null) return null;
  const { uid, name, vendor, instrument } = raw as Record<string, unknown>;
  if (typeof uid !== 'string' || !UID.test(uid)) return null;
  return {
    uid,
    name: text(name, 'Plugin'),
    vendor: text(vendor, ''),
    instrument: instrument === true,
  };
}

/** The item a plugin's output is cabled to, if any. */
export function vstTarget(metadata: Record<string, unknown>): string | null {
  const to = metadata.vst_to;
  return typeof to === 'string' && to ? to : null;
}

/** Metadata for a new plugin item. */
export const vstMetadata = (plugin: VstInfo): Record<string, unknown> => ({
  vst: {
    uid: plugin.uid,
    name: plugin.name,
    vendor: plugin.vendor,
    instrument: plugin.instrument,
  },
});

/** World size of a new plugin card at `zoom` (the same on screen at any zoom). */
export function vstSize(zoom: number): { width: number; height: number } {
  const scale = 1 / (zoom > 0 ? zoom : 1);
  return { width: VST_CARD.width * scale, height: VST_CARD.height * scale };
}

export type VstPorts = { input: boolean; output: boolean };

/**
 * Which ports a plugin shows. Before it is loaded, by its kind — an
 * instrument only sends sound, an effect takes it in and sends it on. Once
 * loaded, the plugin's own word: one with no audio channels on a side has
 * no port there.
 */
export function vstPorts(
  instrument: boolean,
  status?: Pick<VstNodeStatus, 'status' | 'instrument' | 'inputs' | 'outputs'>,
): VstPorts {
  const loaded = status?.status === 'loaded' ? status : undefined;
  const isInstrument = loaded?.instrument ?? instrument;
  return {
    input: !isInstrument && loaded?.inputs !== 0,
    output: loaded?.outputs !== 0,
  };
}

/** World units per card px: a node of any size shows its whole face. */
export const vstUnit = (box: Pick<PluginBox, 'width' | 'vst'>) =>
  box.width / vstFace(box.vst?.view).width;

/** Where a port's centre is, in world coordinates: at either end of the
 *  header strip. */
export function portPoint(box: PluginBox, side: 'in' | 'out'): Point {
  const face = vstFace(box.vst?.view);
  const unit = box.width / face.width;
  const reach = Math.max(0, box.width / 2 - PORT_INSET * unit);
  const localX = side === 'in' ? -reach : reach;
  const localY = ((face.header - face.height) / 2) * unit;
  const radians = (box.rotation * Math.PI) / 180;
  return {
    x: box.x + box.width / 2 + localX * Math.cos(radians) - localY * Math.sin(radians),
    y: box.y + box.height / 2 + localX * Math.sin(radians) + localY * Math.cos(radians),
  };
}

/** A plugin is used in the app's window between these many times its
 *  editor's own size (the host's limits, vst-host/src/EditorView.cpp):
 *  smaller, it is a picture — nothing on it could be hit. */
export const LIVE_ZOOM = { min: 0.5, max: 3 };

/** Could an editor `own` physical px across be used `width` px across?
 *  `fixed`: its plugin draws it at its own size only. */
export function usableAt(width: number, own: number, fixed: boolean): boolean {
  if (own <= 0 || width <= 0) return false;
  if (Math.abs(width - own) <= 1.5) return true;
  const zoom = width / own;
  return !fixed && zoom >= LIVE_ZOOM.min && zoom <= LIVE_ZOOM.max;
}

/** Room kept round a plugin the camera is brought to, screen px — at the
 *  top, enough to clear the app's own strip. */
export const FOCUS_ROOM = { side: 24, top: 56, bottom: 24 };

export type VstFocus = {
  /** The camera. */
  x: number;
  y: number;
  zoom: number;
  /** The plugin's editor can be used there. */
  live: boolean;
};

/**
 * The camera that shows a plugin's node whole: as large as the board's view
 * lets it be while its editor can still be used — no larger than a plugin
 * can draw itself, and for one that only draws at its own size, that size
 * whenever it fits. `view`: the board on screen (CSS px; `left`/`top` its
 * corner in the window); `ratio`: device px per CSS px; `clamp`: the zooms
 * the camera has.
 */
export function vstFocus(
  node: PluginBox,
  editor: { w: number; h: number; scale: number; fixed: boolean } | null | undefined,
  view: { width: number; height: number; left?: number; top?: number },
  ratio: number,
  clamp: (zoom: number) => number = (zoom) => zoom,
): VstFocus | null {
  const wide = view.width - FOCUS_ROOM.side * 2;
  const tall = view.height - FOCUS_ROOM.top - FOCUS_ROOM.bottom;
  if (wide <= 0 || tall <= 0 || node.width <= 0 || node.height <= 0 || ratio <= 0) return null;
  const fit = Math.min(wide / node.width, tall / node.height);
  const body = editor && editor.w > 0 && editor.h > 0 ? vstBodyRect(node) : null;
  // The zoom at which the editor is its own size on this screen.
  const own = body && editor ? (editor.w * editor.scale) / (body.width * ratio) : null;
  let zoom = fit;
  if (own !== null && editor) {
    zoom = editor.fixed ? (own <= fit ? own : fit) : Math.min(fit, own * (LIVE_ZOOM.max - 0.02));
  }
  zoom = clamp(zoom);
  // In the middle of the room there is.
  let x = FOCUS_ROOM.side + (wide - node.width * zoom) / 2 - node.x * zoom;
  let y = FOCUS_ROOM.top + (tall - node.height * zoom) / 2 - node.y * zoom;
  if (!body || !editor) return { x, y, zoom, live: false };
  // The editor's corner on a whole device pixel: its picture and the editor
  // itself then cover each other exactly.
  const snap = (camera: number, at: number, origin: number) => {
    const device = (origin + camera + at * zoom) * ratio;
    return camera + (Math.round(device) - device) / ratio;
  };
  x = snap(x, body.x, view.left ?? 0);
  y = snap(y, body.y, view.top ?? 0);
  const live =
    usableAt(Math.round(body.width * zoom * ratio), editor.w * editor.scale, editor.fixed) &&
    usableAt(Math.round(body.height * zoom * ratio), editor.h * editor.scale, editor.fixed);
  return { x, y, zoom, live };
}

/** Where the plugin's editor is in a node, in world coordinates (the node
 *  unrotated); null while the node is only a card. */
export function vstBodyRect(
  box: PluginBox,
): { x: number; y: number; width: number; height: number } | null {
  const face = vstFace(box.vst?.view);
  if (!face.body) return null;
  const unit = box.width / face.width;
  return {
    x: box.x + face.body.x * unit,
    y: box.y + face.body.y * unit,
    width: face.body.width * unit,
    height: face.body.height * unit,
  };
}

/**
 * The box a plugin item should have for the editor size `view`, or null when
 * it has it. Its scale (world units per card px) is kept: read off the face
 * the box has the shape of — the one its own `current` size gives, else the
 * bare card (an undo can bring that back), else the new face (its width
 * stays). A card growing into its editor grows about its centre; an editor
 * that changes size keeps its top-left corner, so it stays put under the
 * pointer that is resizing it.
 */
export function vstBoxFor(
  box: Pick<Box, 'x' | 'y' | 'width' | 'height'>,
  current: VstView | null,
  view: VstView,
): Pick<Box, 'x' | 'y' | 'width' | 'height'> | null {
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-3);
  const shaped = (face: VstFace) => near(box.width / box.height, face.width / face.height);
  const next = vstFace(view);
  const was = vstFace(current);
  const card = vstFace(null);
  const from = shaped(was) ? was : shaped(card) ? card : next;
  const unit = box.width / from.width;
  const width = next.width * unit;
  const height = next.height * unit;
  if (near(width, box.width) && near(height, box.height)) return null;
  return from.body === null
    ? {
        x: box.x + (box.width - width) / 2,
        y: box.y + (box.height - height) / 2,
        width,
        height,
      }
    : { x: box.x, y: box.y, width, height };
}

/** Which of a card's ports a world point is on (the nearer, when both reach). */
export function portAt(box: PluginBox, ports: VstPorts, point: Point): 'in' | 'out' | null {
  const reach = PORT_REACH * vstUnit(box);
  let best: { side: 'in' | 'out'; distance: number } | null = null;
  for (const side of ['in', 'out'] as const) {
    if (!(side === 'in' ? ports.input : ports.output)) continue;
    const centre = portPoint(box, side);
    const distance = Math.hypot(point.x - centre.x, point.y - centre.y);
    if (distance <= reach && (!best || distance < best.distance)) best = { side, distance };
  }
  return best?.side ?? null;
}

/** A plugin as the cable rules see it. */
export type VstLink = { id: string; to: string | null; input: boolean; output: boolean };

/** The cables that carry sound: from a plugin with an output into another
 *  plugin that is on the board and has an input. */
export function cables(nodes: readonly VstLink[]): { from: string; to: string }[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return nodes.flatMap((node) => {
    const target = node.to ? byId.get(node.to) : undefined;
    return node.output && target?.input && target.id !== node.id
      ? [{ from: node.id, to: target.id }]
      : [];
  });
}

/** Would a cable from `from` into `to` feed a plugin its own output? */
export function wouldLoop(nodes: readonly VstLink[], from: string, to: string): boolean {
  const next = new Map(cables(nodes).map((cable) => [cable.from, cable.to]));
  const seen = new Set<string>();
  for (let at: string | undefined = to; at !== undefined && !seen.has(at); at = next.get(at)) {
    if (at === from) return true;
    seen.add(at);
  }
  return false;
}

/** May `from`'s output be cabled into `to`? (An output carries one cable,
 *  so the one it has now is the one being moved: it doesn't count.) */
export function canConnect(nodes: readonly VstLink[], from: string, to: string): boolean {
  const source = nodes.find((node) => node.id === from);
  const target = nodes.find((node) => node.id === to);
  if (!source?.output || !target?.input || from === to) return false;
  const unplugged = nodes.map((node) => (node.id === from ? { ...node, to: null } : node));
  return !wouldLoop(unplugged, from, to);
}

/** The plugins whose sound goes to the audio device: loaded, with an
 *  output, and not cabled into another loaded plugin. */
export function terminals(nodes: readonly VstLink[], loaded: ReadonlySet<string>): Set<string> {
  const live = nodes.filter((node) => loaded.has(node.id));
  const feeding = new Set(cables(live).map((cable) => cable.from));
  return new Set(live.filter((node) => node.output && !feeding.has(node.id)).map((n) => n.id));
}

/**
 * What the plugin host has to know about a board, as one string: which
 * plugins, and their cables. It changes exactly when the host must be told
 * again — a card moved, or a plugin's saved settings, change nothing.
 * Empty: the board has no plugins.
 */
export function graphSignature(items: readonly Pick<Item, 'id' | 'type' | 'metadata'>[]): string {
  return items
    .filter((item) => item.type === VST_TYPE)
    .map((item) => {
      const uid = vstInfo(item.metadata)?.uid ?? '';
      return `${item.id}:${uid}>${vstTarget(item.metadata) ?? ''}`;
    })
    .sort()
    .join('|');
}

/** A cable's curve: leaves its output and enters its input level, bowing
 *  out by at least `slack` so a short or backwards cable still reads. */
export function cableCurve(from: Point, to: Point, slack: number): { c1: Point; c2: Point } {
  const bow = Math.max(Math.abs(to.x - from.x) / 2, slack);
  return { c1: { x: from.x + bow, y: from.y }, c2: { x: to.x - bow, y: to.y } };
}

/**
 * A copied plugin's cable: it follows its target when that was copied too
 * (`ids`: original → copy), stays on the original when that is still on
 * the board, and is dropped otherwise. Returns the same object when
 * nothing changes.
 */
export function retargetCable(
  metadata: Record<string, unknown>,
  ids: ReadonlyMap<string, string>,
  onBoard: (id: string) => boolean,
): Record<string, unknown> {
  const to = vstTarget(metadata);
  if (!to) return metadata;
  const copy = ids.get(to);
  if (copy) return { ...metadata, vst_to: copy };
  if (onBoard(to)) return metadata;
  const { vst_to: _dropped, ...rest } = metadata;
  return rest;
}

/**
 * The installed plugins of one kind as menu choices: one per plugin (a
 * plugin installed in two folders is one plugin), by name, each label
 * unique — two plugins of one name are told apart by their makers.
 */
export function pluginChoices<P extends VstInfo>(
  plugins: readonly P[],
  instrument: boolean,
): { plugin: P; label: string }[] {
  const seen = new Set<string>();
  const kind = plugins.filter((plugin) => {
    if (plugin.instrument !== instrument || seen.has(plugin.uid)) return false;
    seen.add(plugin.uid);
    return true;
  });
  const count = new Map<string, number>();
  for (const plugin of kind) count.set(plugin.name, (count.get(plugin.name) ?? 0) + 1);
  const labels = new Set<string>();
  return kind
    .map((plugin) => {
      let label =
        (count.get(plugin.name) ?? 0) > 1 && plugin.vendor
          ? `${plugin.name} (${plugin.vendor})`
          : plugin.name;
      for (let copy = 2; labels.has(label); copy += 1) label = `${plugin.name} ${copy}`;
      labels.add(label);
      return { plugin, label };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Is this a plugin file's name (`Vital.vst3`)? */
export const isPluginFileName = (name: string) => /\.vst3$/i.test(name.trim());

/**
 * The installed plugins a dropped plugin file holds: those the host's scan
 * found in a file of that name (folders never come into it — a page isn't
 * told where a dropped file was, and a board never says where one is).
 * One per plugin, instruments first.
 */
export function pluginsInFile<P extends VstInfo & { file?: string }>(
  plugins: readonly P[],
  fileName: string,
): P[] {
  const wanted = fileName.trim().toLowerCase();
  const seen = new Set<string>();
  return plugins
    .filter((plugin) => {
      if (!wanted || plugin.file?.toLowerCase() !== wanted || seen.has(plugin.uid)) return false;
      seen.add(plugin.uid);
      return true;
    })
    .sort((a, b) => Number(b.instrument) - Number(a.instrument) || a.name.localeCompare(b.name));
}

/** A card's status line and how it reads. */
export type VstTone = 'on' | 'idle' | 'off';

/**
 * The line under a plugin's name. `pending`: the host is being asked.
 * `terminal`: its sound goes to the audio device.
 */
export function vstStatusLine(
  status: VstNodeStatus | undefined,
  terminal: boolean,
  pending: boolean,
): { text: string; tone: VstTone } {
  if (!status) return { text: pending ? 'Loading…' : 'Not loaded', tone: 'idle' };
  switch (status.status) {
    case 'loaded':
      return { text: terminal ? 'Playing to output' : 'Loaded', tone: 'on' };
    case 'missing':
      return { text: 'Not installed here', tone: 'off' };
    case 'failed':
      return { text: status.error ? `Can’t load · ${status.error}` : 'Can’t load', tone: 'off' };
    case 'over_limit':
      return { text: 'Over the plugin limit', tone: 'idle' };
    case 'crashed':
      return { text: 'Crashed · Reload to retry', tone: 'off' };
    case 'stopped':
      return { text: 'Plugin host stopped', tone: 'off' };
    case 'unavailable':
      return { text: 'Plugins aren’t available', tone: 'idle' };
  }
}
