import { type RefObject, useEffect, useMemo, useRef } from 'react';
import {
  type BatchRequestOp,
  closeVstEditor,
  type Item,
  openVstEditor,
  openVstFolder,
  playVstNote,
  type VstGraph,
  type VstPlugin,
} from '@/api/client';
import type { BoardCanvas } from '@/canvas/BoardCanvas';
import { heldModifiers, resolvePress } from '@/canvas/bindings';
import { clampZoom, screenToWorld, worldToScreen } from '@/canvas/coordinates';
import { isHeld } from '@/canvas/heldKeys';
import type { CanvasNode, SpriteNode } from '@/canvas/nodes/types';
import { renderedCamera } from '@/canvas/renderedCamera';
import { toolItem } from '@/color/items';
import type { MenuEntry } from '@/components/BoardContextMenu';
import { features } from '@/features';
import { isDesktop } from '@/shell/desktop';
import { useVstStore } from '@/state/vstStore';
import { vstFrames } from './frames';
import {
  canConnect,
  graphSignature,
  isPluginFileName,
  pluginChoices,
  pluginsInFile,
  portAt,
  portPoint,
  VST_TYPE,
  type VstLink,
  type VstNodeStatus,
  vstBodyRect,
  vstBoxFor,
  vstFocus,
  vstInfo,
  vstMetadata,
  vstPorts,
  vstSize,
  vstView,
} from './items';
import { VstLive } from './live';

/** The host is told of a board change this long after the last one. */
const SYNC_DELAY_MS = 120;
/** A press on a port that travels less than this is a click, not a cable. */
const CABLE_CLICK_PX = 4;
/** After the camera is brought to a plugin, or the plugin's editor changes
 *  size, the node may still be taking its editor's size: for this long a
 *  change of the node's box is that, and the camera goes with it. Later it
 *  is somebody moving the node, and the camera is theirs again. */
const FOCUS_SETTLE_MS = 2500;
/** A plugin double-clicked to be used has this long to turn out to draw at
 *  its own size only (the host asks it for another, and waits for it): one
 *  that then can't be used in place opens in a window of its own. */
const FOCUS_USE_MS = 4000;

type Point = { x: number; y: number };

type VstDeps = {
  /** The open board — the one whose plugins play — and its items. */
  boardId: string | null;
  items: readonly Item[] | undefined;
  canvas: RefObject<BoardCanvas | null>;
  host: RefObject<HTMLElement | null>;
  /** Every node of the board, by id (live previews included). */
  nodes: ReadonlyMap<string, CanvasNode>;
  /** How many of this client's writes the server hasn't confirmed yet. */
  unsent: () => number;
  /** One board command (one undo step). */
  commit: (ops: BatchRequestOp[], label: string) => void;
  /** Board writes that are no command of the user's (never an undo step):
   *  a plugin's node taking the size of its editor. */
  send: (ops: BatchRequestOp[]) => void;
  topZ: () => number;
  select: (ids: string[]) => void;
  /** The selected nodes' ids. */
  selected: () => readonly string[];
  /** A toast: with a message it stays until dismissed, without it passes. */
  notify: (title: string, message?: string) => void;
};

const nothing = () => undefined;
const reason = (error: unknown) => (error instanceof Error ? error.message : undefined);

/** Why a plugin that isn't loaded can't do what was asked. */
function whyNot(name: string, status: VstNodeStatus | undefined, limit: number): string {
  switch (status?.status) {
    case 'missing':
      return `${name} isn’t installed on this computer.`;
    case 'over_limit':
      return `Only ${limit} ${limit === 1 ? 'plugin runs' : 'plugins run'} at once (Settings → Audio).`;
    case 'crashed':
      return `${name} stopped the plugin host. Reload Plugin tries it again.`;
    case 'failed':
      return `${name} didn’t load${status.error ? `: ${status.error}` : ''}. Reload Plugin tries it again.`;
    case 'stopped':
      return 'The plugin host stopped. Reload Plugin starts it again.';
    case 'unavailable':
      return 'This build of RefThing has no plugin host.';
    default:
      return `${name} is still loading.`;
  }
}

/**
 * Plugins on the board (VST): everything React needs to do about them, so
 * App only wires it in. The board's plugin items and cables are ordinary
 * board data; this keeps the plugin host running what the board says
 * (`PUT /api/vst/graph`, after each change that matters), hands the canvas
 * what the host answered, and owns the gestures — a cable pulled from a
 * port, a plugin's own editor (live in its node under the pointer, or in a
 * window), plugin files dropped on the board, the menus.
 */
export function useVst(deps: VstDeps) {
  const latest = useRef(deps);
  latest.current = deps;
  const statuses = useVstStore((state) => state.nodes);
  const syncing = useVstStore((state) => state.syncing);
  const available = useVstStore((state) => state.available);
  const plugins = useVstStore((state) => state.plugins);
  const listing = useVstStore((state) => state.listing);

  // The canvas paints each card from the host's word.
  useEffect(() => {
    latest.current.canvas.current?.setVstStatuses(new Map(Object.entries(statuses)), syncing);
  }, [statuses, syncing]);

  /** Say what went wrong with a graph request — once per problem. */
  const lastProblem = useRef<string | null>(null);
  const report = (graph: VstGraph | null) => {
    const problem =
      graph === null
        ? useVstStore.getState().error
        : (graph.error ??
          (graph.device_error ? `No sound: ${graph.device_error} (Settings → Audio)` : null));
    if (problem && problem !== lastProblem.current) latest.current.notify('Plugins', problem);
    lastProblem.current = problem;
  };
  const reportRef = useRef(report);
  reportRef.current = report;

  // Keep the host in step with the board. The server reads the plugins from
  // its own database, so this client's writes must have landed first.
  const { boardId, items } = deps;
  const signature = useMemo(() => (features.vst ? graphSignature(items ?? []) : ''), [items]);
  const hostHasPlugins = useRef(false);
  useEffect(() => {
    // Boards without plugins never start (or even ask about) the host.
    if (signature === '' && !hostHasPlugins.current) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      while (!cancelled && latest.current.unsent() > 0) {
        await new Promise((resolve) => window.setTimeout(resolve, 40));
      }
      if (cancelled) return;
      hostHasPlugins.current = signature !== '';
      reportRef.current(await useVstStore.getState().sync(boardId));
    }, SYNC_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [boardId, signature]);

  // A plugin's node takes the size of the plugin's own editor, once the host
  // has shown it (and again whenever the plugin changes that size, or an
  // undo brings an older box back). Not a command of the user's: no undo step.
  const fitted = useRef(new Map<string, { key: string; at: number }>());
  const fit = (itemId: string) => {
    const editor = vstFrames.get(itemId)?.editor;
    const item = latest.current.items?.find((candidate) => candidate.id === itemId);
    if (!editor || !item || item.type !== VST_TYPE) return;
    const view = { w: Math.round(editor.w), h: Math.round(editor.h) };
    const current = vstView(item.metadata);
    const box = vstBoxFor(item, current, view);
    const known = current?.w === view.w && current.h === view.h;
    if (!box && known) return;
    // The same fix is on its way already (this client's write, not yet back).
    const key = JSON.stringify([view, box]);
    const last = fitted.current.get(itemId);
    if (last?.key === key && performance.now() - last.at < 1500) return;
    fitted.current.set(itemId, { key, at: performance.now() });
    latest.current.send([
      {
        kind: 'update',
        op_id: crypto.randomUUID(),
        item_id: itemId,
        fields: { ...(box ?? {}), ...(known ? {} : { metadata: { vst_view: view } }) },
      },
    ]);
  };
  const fitRef = useRef(fit);
  fitRef.current = fit;
  useEffect(() => vstFrames.subscribe((id) => fitRef.current(id)), []);
  useEffect(() => {
    if (!features.vst) return;
    for (const item of items ?? []) if (item.type === VST_TYPE) fitRef.current(item.id);
  }, [items]);

  // Plugins' editors, live in the app's window under the pointer
  // (vst/live.ts): each loaded plugin on screen is given its place.
  const live = useRef<VstLive | null>(null);
  live.current ??= new VstLive({
    wanted: () => vstFrames.pictured(),
    target: (id) => {
      const node = latest.current.nodes.get(id);
      const hostElement = latest.current.host.current;
      const picture = vstFrames.get(id);
      if (node?.kind !== 'vst' || !hostElement || !picture?.editor || picture.windowed) return null;
      if (useVstStore.getState().nodes[id]?.status !== 'loaded' || node.rotation % 360 !== 0) {
        return null;
      }
      const body = vstBodyRect(node);
      if (!body) return null;
      const bounds = hostElement.getBoundingClientRect();
      const camera = renderedCamera.get();
      const corner = worldToScreen(body, camera, bounds);
      return {
        rect: { ...corner, width: body.width * camera.zoom, height: body.height * camera.zoom },
        editor: picture.editor,
        board: { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height },
      };
    },
    above: (id) => {
      const hostElement = latest.current.host.current;
      const over = latest.current.canvas.current?.nodesOver(id) ?? [];
      if (!hostElement || over.length === 0) return [];
      const bounds = hostElement.getBoundingClientRect();
      const camera = renderedCamera.get();
      return over.map((box) => ({
        ...worldToScreen({ x: box.left, y: box.top }, camera, bounds),
        width: (box.right - box.left) * camera.zoom,
        height: (box.bottom - box.top) * camera.zoom,
      }));
    },
    // The board, and whatever is laid on it (the selection's frame, media
    // controls): everything inside the canvas frame.
    isBoard: (element) =>
      element.closest('.canvas-frame') !== null || element.closest('.app-shell') === null,
    // The buttons the bindings give to the camera: the board's wherever they
    // are pressed, a plugin's editor included.
    boardButtons: () => {
      let buttons = 0;
      for (const button of [0, 1, 2]) {
        const action = resolvePress(button, new Set(), 'item');
        if (action === 'pan' || action === 'drag_zoom') buttons |= 1 << button;
      }
      return buttons;
    },
  });
  // Only the app's own window can take a plugin's editor into it, and only
  // a board with plugins needs watching.
  const hasPlugins = signature !== '';
  useEffect(() => {
    if (!isDesktop || !hasPlugins) return;
    live.current?.start();
    return () => live.current?.stop();
  }, [hasPlugins]);

  // The camera on a plugin: its node is what the board shows — whole, and as
  // large as the window lets it be (vstFocus) — and goes on being that as
  // the window is resized, until the camera is taken somewhere else.
  const focus = useRef<{
    id: string;
    box: string;
    editor: string;
    /** Until when a change of the node's box is the node taking its
     *  editor's size (FOCUS_SETTLE_MS). */
    until: number;
    /** Brought here to be used (a double-click): until when a plugin that
     *  turns out not to be usable here opens in a window of its own. */
    useBy: number;
  } | null>(null);
  /** The camera is being moved by the focus itself, not taken from it. */
  const steering = useRef(false);

  /** What the camera on a plugin depends on: its node's box, its editor. */
  const focusKeys = (id: string): { box: string; editor: string } | null => {
    const node = latest.current.nodes.get(id);
    if (node?.kind !== 'vst') return null;
    const editor = vstFrames.get(id)?.editor;
    return {
      box: [node.x, node.y, node.width, node.height, node.rotation].join(),
      editor: editor ? [editor.w, editor.h, editor.scale, editor.fixed].join() : '',
    };
  };

  /** The camera that shows a plugin's node whole in the board's view. */
  const focusCamera = (id: string) => {
    const node = latest.current.nodes.get(id);
    const hostElement = latest.current.host.current;
    if (node?.kind !== 'vst' || !hostElement) return null;
    const bounds = hostElement.getBoundingClientRect();
    const view = { width: bounds.width, height: bounds.height, left: bounds.left, top: bounds.top };
    // A turned node is a picture: all of it in view, corners included.
    if (node.rotation % 360 !== 0) {
      const around = node.rotatedBounds();
      const box = {
        x: around.left,
        y: around.top,
        width: around.right - around.left,
        height: around.bottom - around.top,
        rotation: 0,
      };
      return vstFocus(box, null, view, window.devicePixelRatio, clampZoom);
    }
    return vstFocus(node, vstFrames.get(id)?.editor, view, window.devicePixelRatio, clampZoom);
  };

  /** Bring the camera to a plugin and keep it there (`toUse`: by a
   *  double-click, which is to use it). False: it can't be. */
  const focusOn = (id: string, toUse = false): boolean => {
    const canvas = latest.current.canvas.current;
    const target = focusCamera(id);
    const keys = focusKeys(id);
    if (!canvas || !target || !keys) {
      if (focus.current?.id === id) focus.current = null;
      return false;
    }
    const now = performance.now();
    const held = focus.current?.id === id ? focus.current : null;
    focus.current = {
      id,
      ...keys,
      until: held && held.editor === keys.editor ? held.until : now + FOCUS_SETTLE_MS,
      useBy: toUse ? now + FOCUS_USE_MS : (held?.useBy ?? 0),
    };
    steering.current = true;
    try {
      canvas.flyTo({ x: target.x, y: target.y, zoom: target.zoom });
    } finally {
      steering.current = false;
    }
    return true;
  };
  const focusOnRef = useRef(focusOn);
  focusOnRef.current = focusOn;

  /**
   * The camera moved (App tells: every pan, zoom and flight). Anything but
   * the focus's own steering takes the camera from the plugin it was on —
   * the board's camera controls work as they always do. (What the pointer
   * does on the plugin's own editor never gets here: that is the plugin's.)
   */
  const cameraMoved = (source?: 'pan' | 'zoom' | 'release' | 'window') => {
    if (!focus.current || steering.current || source === 'release') return;
    if (source === 'window') {
      // The window's edge was dragged and the board stood still on the
      // screen: the plugin is framed again in the window as it is now.
      const id = focus.current.id;
      requestAnimationFrame(() => {
        if (focus.current?.id === id) focusOnRef.current(id);
      });
      return;
    }
    focus.current = null;
  };

  // The focused plugin is framed again whenever what its camera depends on
  // changes by no doing of the user's: the window's size, the plugin's own
  // editor (it took another size, or turned out to draw at one size only),
  // and its node taking the editor's size just after. A node that is moved,
  // resized or turned by hand has the camera let go.
  const refocus = () => {
    const held = focus.current;
    if (!held) return;
    const keys = focusKeys(held.id);
    if (!keys) {
      focus.current = null;
      return;
    }
    if (keys.box === held.box && keys.editor === held.editor) return;
    const now = performance.now();
    const editorChanged = keys.editor !== held.editor;
    if (editorChanged) held.until = now + FOCUS_SETTLE_MS;
    else if (now > held.until) {
      focus.current = null;
      return;
    }
    focusOnRef.current(held.id);
    // Double-clicked to be used, and only now does its plugin turn out to
    // draw at its own size alone — one this window is too small for: in a
    // window of its own, then, as the double-click would have had it.
    if (editorChanged && now <= held.useBy && vstFrames.get(held.id)?.editor?.fixed) {
      if (focusCamera(held.id)?.live === false) {
        if (focus.current?.id === held.id) focus.current.useBy = 0;
        void openWindow(held.id);
      }
    }
  };
  const refocusRef = useRef(refocus);
  refocusRef.current = refocus;
  const { nodes: boardNodes } = deps;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the nodes are the trigger
  useEffect(() => refocusRef.current(), [boardNodes]);
  useEffect(
    () =>
      vstFrames.subscribe((id) => {
        if (focus.current?.id === id) refocusRef.current();
      }),
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the board is the trigger
  useEffect(() => {
    focus.current = null;
  }, [boardId]);
  useEffect(() => {
    const element = latest.current.host.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (focus.current) focusOnRef.current(focus.current.id);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /** The board's plugins as the cable rules see them. */
  const links = (): VstLink[] => {
    const known = useVstStore.getState().nodes;
    const list: VstLink[] = [];
    for (const node of latest.current.nodes.values()) {
      if (node.kind !== 'vst') continue;
      const ports = vstPorts(node.vst?.instrument ?? false, known[node.id]);
      list.push({ id: node.id, to: node.vst?.to ?? null, ...ports });
    }
    return list;
  };

  const setCable = (from: string, to: string | null, label: string) =>
    latest.current.commit(
      [
        {
          kind: 'update',
          op_id: crypto.randomUUID(),
          item_id: from,
          fields: { metadata: { vst_to: to } },
        },
      ],
      label,
    );

  const worldAt = (event: { clientX: number; clientY: number }): Point =>
    screenToWorld(
      event,
      renderedCamera.get(),
      latest.current.host.current?.getBoundingClientRect() ?? new DOMRect(),
    );

  /**
   * A press on the canvas or on the selection's body, before anything else
   * reads it: true when a plugin port took it (bindings: `connect`). A drag
   * from an output pulls its cable — onto another plugin connects them,
   * onto nothing unplugs it. A drag from an input reaches back for a source.
   */
  const portPress = (event: PointerEvent): boolean => {
    if (!features.vst) return false;
    if (resolvePress(event.button, heldModifiers(event, isHeld), 'port') !== 'connect') {
      return false;
    }
    const canvas = latest.current.canvas.current;
    const pressedId = canvas?.nodeIdAt(event.clientX, event.clientY);
    const node = pressedId ? latest.current.nodes.get(pressedId) : undefined;
    if (!canvas || node?.kind !== 'vst') return false;
    const ports = vstPorts(node.vst?.instrument ?? false, useVstStore.getState().nodes[node.id]);
    const side = portAt(node, ports, worldAt(event));
    if (!side) return false;
    event.preventDefault();

    const graph = links();
    const anchor = portPoint(node, side);
    const start = { x: event.clientX, y: event.clientY };
    // An output already cabled: that cable is the one in hand.
    const detached = side === 'out' && node.vst?.to ? node.id : undefined;
    let moved = false;
    /** The plugin under the pointer, when a cable may run to (or from) it. */
    const partnerAt = (at: { clientX: number; clientY: number }): SpriteNode | null => {
      const id = canvas.nodeIdAt(at.clientX, at.clientY);
      const hit = id ? latest.current.nodes.get(id) : undefined;
      if (hit?.kind !== 'vst' || hit.id === node.id) return null;
      return (
        side === 'out'
          ? canConnect(graph, node.id, hit.id)
          : canConnect(graph, hit.id, node.id)
      )
        ? hit
        : null;
    };
    const move = (moveEvent: PointerEvent) => {
      if (
        !moved &&
        Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < CABLE_CLICK_PX
      ) {
        return;
      }
      moved = true;
      const partner = partnerAt(moveEvent);
      // Over a plugin that can take it, the cable snaps to its port.
      const end = partner ? portPoint(partner, side === 'out' ? 'in' : 'out') : worldAt(moveEvent);
      canvas.setCablePreview(
        side === 'out' ? { from: anchor, to: end, detached } : { from: end, to: anchor },
      );
    };
    const finish = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      canvas.setCablePreview(null);
      if (upEvent.type === 'pointercancel') return;
      if (!moved) {
        // A click on a port is a click on its card.
        latest.current.select([node.id]);
        return;
      }
      const partner = partnerAt(upEvent);
      if (partner) {
        const [from, to] = side === 'out' ? [node.id, partner.id] : [partner.id, node.id];
        if (graph.find((link) => link.id === from)?.to !== to) setCable(from, to, 'Connect');
      } else if (detached) {
        setCable(node.id, null, 'Disconnect');
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return true;
  };

  /**
   * A line drawn from one plugin to another connects them (the board's
   * drawn "technical" connection): out of the first into the second, or —
   * where the sound can only go the other way — out of the second into the
   * first. False when it can go neither way (no ports for it, or a loop).
   */
  const connectDrawn = (a: string, b: string): boolean => {
    if (!features.vst) return false;
    const graph = links();
    const pair = canConnect(graph, a, b) ? [a, b] : canConnect(graph, b, a) ? [b, a] : null;
    if (!pair) return false;
    const [from, to] = pair as [string, string];
    if (graph.find((link) => link.id === from)?.to !== to) setCable(from, to, 'Connect');
    return true;
  };

  const nameOf = (itemId: string) => {
    const node = latest.current.nodes.get(itemId);
    return node && node.kind !== 'note' ? node.label : 'The plugin';
  };

  /** Show a plugin's editor in a window of its own (the plugin draws itself
   *  there; one with no editor gets the host's plain controls). */
  const openWindow = async (itemId: string) => {
    const store = useVstStore.getState();
    const status = store.nodes[itemId];
    if (status?.status !== 'loaded') {
      latest.current.notify('Plugin not loaded', whyNot(nameOf(itemId), status, store.limit));
      return;
    }
    live.current?.release(itemId);
    try {
      const { generic } = await openVstEditor(itemId);
      store.setOpen(itemId, true);
      vstFrames.refresh(itemId);
      if (generic && status.open !== true) {
        latest.current.notify(`${nameOf(itemId)} has no window of its own — showing its controls`);
      }
    } catch (error) {
      latest.current.notify('The plugin window didn’t open', reason(error));
    }
  };

  const openWindowRef = useRef(openWindow);
  openWindowRef.current = openWindow;

  const closeWindow = async (itemId: string) => {
    try {
      await closeVstEditor(itemId);
      useVstStore.getState().setOpen(itemId, false);
      vstFrames.refresh(itemId);
    } catch (error) {
      latest.current.notify('The plugin window didn’t close', reason(error));
    }
  };

  /**
   * A plugin double-clicked (bindings: `open_plugin`): to use it. In the
   * app's own window its editor is used in place, under the pointer, so the
   * camera is brought to it — the node whole in the window, as large as it
   * can be used. Where the editor can't be used in the window (RefThing open
   * in a browser, a turned node, a plugin that only draws at a size larger
   * than the window), it opens in a window of its own.
   */
  const open = (itemId: string) => {
    const store = useVstStore.getState();
    const status = store.nodes[itemId];
    if (status?.status !== 'loaded') {
      latest.current.notify('Plugin not loaded', whyNot(nameOf(itemId), status, store.limit));
      return;
    }
    const node = latest.current.nodes.get(itemId);
    if (!isDesktop || status.open || !node || node.rotation % 360 !== 0) {
      void openWindow(itemId);
      return;
    }
    // (An editor not known yet — the plugin has only just loaded — is framed
    // as its card, and again when it is.)
    const target = focusCamera(itemId);
    if (target && !target.live && vstFrames.get(itemId)?.editor) {
      void openWindow(itemId);
      return;
    }
    latest.current.select([itemId]);
    focusOn(itemId, true);
  };

  /** Try a plugin again though it failed or crashed (starts the host too). */
  const reload = async (itemId: string) => {
    lastProblem.current = null;
    report(await useVstStore.getState().sync(latest.current.boardId, { reload: itemId }));
  };

  const testNote = async () => {
    try {
      await playVstNote();
    } catch (error) {
      latest.current.notify('No note was played', reason(error));
    }
  };

  const add = (plugin: VstPlugin, world: Point, alreadyAdded = 0) => {
    const { boardId: board, items: current } = latest.current;
    if (!board) return;
    const size = vstSize(renderedCamera.get().zoom);
    const id = crypto.randomUUID();
    latest.current.commit(
      [
        {
          kind: 'restore_item',
          op_id: crypto.randomUUID(),
          tag_ids: [],
          item: toolItem({
            id,
            boardId: board,
            type: VST_TYPE,
            x: world.x - size.width / 2,
            y: world.y - size.height / 2,
            ...size,
            zIndex: latest.current.topZ() + 1,
            metadata: vstMetadata(plugin),
          }),
        },
      ],
      `Add ${plugin.name}`,
    );
    latest.current.select([id]);
    const running = useVstStore.getState().limit;
    const count = (current ?? []).filter((item) => item.type === VST_TYPE).length + alreadyAdded;
    if (count >= running) {
      latest.current.notify(
        'Over the plugin limit',
        `Only ${running} ${running === 1 ? 'plugin runs' : 'plugins run'} at once (Settings → Audio). ${plugin.name} loads when there is room.`,
      );
    }
  };

  /** Show where plugins are installed, in the system's file manager. */
  const openFolder = async () => {
    try {
      await openVstFolder();
    } catch (error) {
      latest.current.notify('The plugin folder didn’t open', reason(error));
    }
  };

  /** Is this a file that is a plugin (to load, not to keep as a file)? */
  const takesFile = (file: { name: string }) => features.vst && isPluginFileName(file.name);

  /**
   * Plugin files dropped on the board (or chosen): each becomes the plugin
   * it holds — the installed one of that file name, as the host's scan
   * found it. The file itself is not read, kept or copied anywhere: a
   * plugin that isn't installed is said to be, with where it belongs.
   */
  const addFiles = async (fileNames: readonly string[], world: Point) => {
    const names = [...new Set(fileNames.map((name) => name.trim()).filter(Boolean))];
    if (names.length === 0) return;
    const store = useVstStore.getState;
    const settled = async () => {
      while (store().listing !== 'idle') {
        await new Promise((resolve) => window.setTimeout(resolve, 60));
      }
    };
    await settled();
    await store().loadPlugins();
    await settled();
    if (store().available === false) {
      latest.current.notify(
        'Plugins aren’t available',
        `This build of RefThing has no plugin host, so ${names.join(', ')} can’t be loaded.`,
      );
      return;
    }
    // Not in the list: installed since the last look, perhaps.
    if (names.some((name) => pluginsInFile(store().plugins, name).length === 0)) {
      latest.current.notify('Looking for plugins…');
      await store().scan();
    }
    const zoom = renderedCamera.get().zoom;
    const missing: string[] = [];
    let added = 0;
    for (const name of names) {
      const found = pluginsInFile(store().plugins, name);
      const plugin = found[0];
      if (!plugin) {
        missing.push(name);
        continue;
      }
      // Each a little down and right of the last, so none hides another.
      const shift = (added * 36) / zoom;
      add(plugin, { x: world.x + shift, y: world.y + shift }, added);
      added += 1;
      if (found.length > 1) {
        latest.current.notify(
          `${name} holds ${found.length} plugins`,
          `Added ${plugin.name}. The others are in the board’s menu, under More Formats → VST3.`,
        );
      }
    }
    if (missing.length > 0) {
      const list = missing.join(', ');
      latest.current.notify(
        missing.length === 1 ? `${list} isn’t installed` : 'Plugins not installed',
        `RefThing loads plugins that are installed on this computer. Put ${list} in your VST3 folder (the board’s menu: More Formats → VST3 → Open Folder) and drop ${missing.length === 1 ? 'it' : 'them'} here again.`,
      );
    }
  };

  /**
   * The bare-canvas menu is opening: have the plugin list ready, and up to
   * date. The host says when plugins were installed or removed since it last
   * looked, and the list is then scanned again — there is no scan to ask
   * for. A plugin a scan had to leave out is said once, as it happens.
   */
  const wantPlugins = () => {
    if (!features.vst) return;
    const store = useVstStore.getState;
    const leftOut = store().available === null ? null : store().skipped;
    void store()
      .loadPlugins(true)
      .then(() => {
        const now = leftOut ? store().skipped.filter((file) => !leftOut.includes(file)) : [];
        if (now.length > 0) {
          latest.current.notify(
            'Left out of the plugin list',
            `${now.join(', ')} stopped the scan.`,
          );
        }
      });
  };

  /**
   * The bare-canvas menu's More Formats entries: under VST3, every installed
   * plugin — instruments, then effects — to add at `world`. None where
   * plugins can't run.
   */
  const formatEntries = (world: Point): MenuEntry[] => {
    if (!features.vst || available === false) return [];
    const waiting = listing !== 'idle' || available === null;
    const list = (instrument: boolean): MenuEntry[] => {
      const choices = pluginChoices(plugins, instrument);
      return [
        { separator: true, heading: true, label: instrument ? 'Instruments' : 'Effects' },
        ...(choices.length > 0
          ? choices.map(({ plugin, label }) => ({ label, action: () => add(plugin, world) }))
          : [
              {
                label: waiting
                  ? 'Looking for plugins…'
                  : instrument
                    ? 'No instruments installed'
                    : 'No effects installed',
                disabled: true,
                action: nothing,
              },
            ]),
      ];
    };
    return [
      {
        label: 'VST3',
        action: nothing,
        submenu: [
          ...list(true),
          ...list(false),
          { separator: true, label: 'folder' },
          // Where plugins are installed. One put there is in this list the
          // next time the menu opens (wantPlugins).
          { label: 'Open Folder', action: () => void openFolder() },
        ],
      },
    ];
  };

  /** Menu entries for a lone selected plugin. */
  const nodeEntries = (node: SpriteNode): MenuEntry[] => {
    const status = statuses[node.id];
    const loaded = status?.status === 'loaded';
    const into = links().filter((link) => link.to === node.id && link.id !== node.id);
    const cabled = !!node.vst?.to || into.length > 0;
    const inWindow = loaded && status.open === true;
    return [
      // In the app's own window the plugin is used in place, under the
      // pointer: the camera on it shows it whole.
      ...(isDesktop && !inWindow
        ? [
            {
              label: 'Zoom to Plugin',
              shortcut: 'Double-click',
              disabled: !loaded,
              action: () => {
                latest.current.select([node.id]);
                focusOn(node.id);
              },
            },
          ]
        : []),
      inWindow
        ? { label: 'Close Plugin Window', action: () => void closeWindow(node.id) }
        : {
            label: isDesktop ? 'Open in Its Own Window' : 'Open Plugin Window',
            action: () => void openWindow(node.id),
          },
      {
        label: 'Play Test Note',
        disabled: !Object.values(statuses).some((other) => other.status === 'loaded'),
        action: () => void testNote(),
      },
      {
        label: 'Unplug Cables',
        disabled: !cabled,
        action: () =>
          latest.current.commit(
            [...(node.vst?.to ? [node.id] : []), ...into.map((link) => link.id)].map((id) => ({
              kind: 'update' as const,
              op_id: crypto.randomUUID(),
              item_id: id,
              fields: { metadata: { vst_to: null } },
            })),
            'Unplug Cables',
          ),
      },
      { label: 'Reload Plugin', action: () => void reload(node.id) },
      { separator: true, label: 'plugin' },
    ];
  };

  /** A `job` message from the server about the plugin host. */
  const onServerEvent = (kind: string, payload: unknown) => {
    const fields = (payload ?? {}) as {
      item_id?: unknown;
      plugin?: unknown;
      state?: unknown;
      button?: unknown;
    };
    if (kind === 'vst_editor') {
      // What the pointer did to a plugin's editor in the app's window.
      const id = fields.item_id;
      if (typeof id !== 'string' || latest.current.nodes.get(id)?.kind !== 'vst') return;
      const store = useVstStore.getState();
      if (fields.state === 'shown') {
        store.setLive(id);
      } else if (fields.state === 'hidden') {
        if (store.live === id) store.setLive(null);
        // The node shows its picture again: one of the editor as it is now.
        vstFrames.refresh(id);
      } else if (fields.state === 'pressed' && typeof fields.button === 'number') {
        // A press on a plugin's editor is the plugin's (a knob, a key) —
        // and, as on any node, it selects the node (bindings: what that
        // button does to an item that isn't selected). Never more than
        // that: the keys held belong to the plugin's own gesture.
        if (latest.current.selected().includes(id)) return;
        if (resolvePress(fields.button, new Set(), 'item') === 'move_item') {
          latest.current.select([id]);
        }
      }
      return;
    }
    if (kind === 'vst_editor_closed') {
      if (typeof fields.item_id === 'string') {
        useVstStore.getState().setOpen(fields.item_id, false);
        // Its node shows it again: a picture at once.
        vstFrames.refresh(fields.item_id);
      }
      return;
    }
    if (kind !== 'vst_host_stopped') return;
    // The plugin it was opening is left out; everything else starts again.
    const blamed = (latest.current.items ?? [])
      .filter((item) => item.type === VST_TYPE)
      .map((item) => vstInfo(item.metadata))
      .find((plugin) => plugin?.uid === fields.plugin);
    latest.current.notify(
      blamed ? `${blamed.name} stopped the plugin host` : 'The plugin host stopped',
      blamed
        ? 'It was left out and the others are starting again. Reload Plugin, in its menu, tries it again.'
        : 'The plugins are starting again.',
    );
    void useVstStore.getState().sync(latest.current.boardId).then(reportRef.current);
  };

  return {
    portPress,
    connectDrawn,
    open,
    cameraMoved,
    /** A menu or panel opened or closed: it may lie over a live editor. */
    pageChanged: () => live.current?.poke(),
    takesFile,
    addFiles,
    wantPlugins,
    formatEntries,
    nodeEntries,
    onServerEvent,
  };
}
