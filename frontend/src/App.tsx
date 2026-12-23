import {
  type ComponentType,
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { BatchQueue } from '@/api/batchQueue';
import {
  type BatchRequestOp,
  type BlobInfo,
  type BoardFileStatus,
  type BoardSnapshot,
  blobUrl,
  createSession,
  fetchBindingsOverride,
  fetchBoardFile,
  fetchBoardsFolder,
  fetchHealth,
  type HealthStatus,
  type Item,
  isBoardFile,
  linkBoardFile,
  type Note,
  openCopy,
  resolveYoutube,
  uploadTexture,
} from '@/api/client';
import { CLIENT_ID } from '@/api/clientId';
import { BoardSync } from '@/api/ws';
import { BoardCanvas, type ViewportState } from '@/canvas/BoardCanvas';
import {
  applyBindingsOverride,
  bindings,
  heldModifiers,
  resolveKey,
  resolvePress,
} from '@/canvas/bindings';
import { screenToWorld } from '@/canvas/coordinates';
import { isHeld } from '@/canvas/heldKeys';
import type { DrawnPath } from '@/canvas/NodeInteractionController';
import {
  itemFields,
  itemToNode,
  itemWithPatch,
  noteTextHeight,
  noteToNode,
  noteWithResize,
} from '@/canvas/nodes/adapters';
import {
  DEFAULT_MODEL_SETTINGS,
  isDefaultView,
  type ModelSettings,
  type TextureChannel,
  viewOf,
} from '@/canvas/nodes/modelView';
import {
  BOLD,
  type CustomFont,
  DEFAULT_NOTE_STYLE,
  fontFamily,
  isBold,
  NOTE_FONTS,
  NOTE_LIMITS,
  type NoteFont,
  type NoteFontId,
  type NoteStyle,
  noteStyle,
  noteText,
  restyled,
  sameFont,
} from '@/canvas/nodes/noteText';
import { outlineRadius } from '@/canvas/nodes/registry';
import type { CanvasNode, NodeChange, NodePatch, SpriteNode } from '@/canvas/nodes/types';
import { CameraBound, renderedCamera } from '@/canvas/renderedCamera';
import { type Guide, recrop } from '@/canvas/transform';
import { harmonize, hexToHsv, hsvToHex } from '@/color/harmony';
import {
  DEFAULT_WHEEL,
  isBoardItem,
  joinTarget,
  PALETTE_TYPE,
  type PaletteBox,
  paletteSize,
  swatchAt,
  toolItem,
  WHEEL_SIZE,
  WHEEL_TYPE,
  type WheelState,
} from '@/color/items';
import { extractPalette } from '@/color/sample';
import { wheelDetail } from '@/color/wheelLayout';
import { BoardContextMenu, type MenuEntry } from '@/components/BoardContextMenu';
import { BoardSwitcher } from '@/components/BoardSwitcher';
import { ColorWheelPanel } from '@/components/ColorWheelPanel';
import { DrawToolbar } from '@/components/DrawToolbar';
import { type GifControls, GifPlayer } from '@/components/GifPlayer';
import { type MediaHandle, MediaPlayer } from '@/components/MediaPlayer';
import { ModelGizmo } from '@/components/ModelGizmo';
import { dragModelView, ModelOrbit } from '@/components/ModelOrbit';
import { NoteEditor } from '@/components/NoteEditor';
import { PaletteHexTip } from '@/components/PaletteHexTip';
import { PdfPlayer } from '@/components/PdfPlayer';
import SearchBar, { emptyFilter, type FilterState } from '@/components/SearchBar';
import { SelectionOverlay } from '@/components/SelectionOverlay';
import { SettingsSheet } from '@/components/SettingsSheet';
import { SnapshotManager } from '@/components/SnapshotManager';
import { StrokeJoints } from '@/components/StrokeJoints';
import { OpenTarget, type Toast, Toasts } from '@/components/Toasts';
import { WindowControls } from '@/components/WindowControls';
import { type YoutubeHandle, YoutubePlayer } from '@/components/YoutubePlayer';
import { useDrawTool } from '@/draw/drawTool';
import {
  anchorAt,
  drawnJoints,
  fitBox,
  grow,
  jointHandlePx,
  jointHandles,
  lineWidthAt,
  loosened,
  pointInBox,
  pulledJoints,
  rejoined,
  STROKE_COLORS,
  STROKE_TYPE,
  STROKE_WIDTHS,
  type Stroke,
  type StrokeStyle,
  settledStroke,
  strokeClip,
  strokeMetadata,
} from '@/draw/strokes';
import { features } from '@/features';
import { ensureFonts, useFonts } from '@/fonts/library';
import { nearestStep, weightsOf } from '@/fonts/weights';
import {
  onlyLink,
  setPoint,
  videoBox,
  watchUrl,
  type YoutubeClip,
  type YoutubeLink,
  youtubeItem,
  youtubeLink,
  youtubeLinks,
} from '@/media/youtube';
import { fittedBox, type PdfInfo, pdfState, turnPage } from '@/pdf/pages';
import {
  beginWindowMove,
  chooseBoardFileToOpen,
  chooseBoardFileToSave,
  chooseFolder,
  isDesktop,
  onBoardFileOpened,
  openInDefaultApp,
  opensFilesLocally,
  openWebPage,
  setNativeGlass,
  takeLaunchBoardFile,
} from '@/shell/desktop';
import { canUpdate, useUpdates } from '@/shell/updater';
import { useBoardStore } from '@/state/boardStore';
import {
  boardZoom,
  type Camera,
  type Clipboard,
  copySelection,
  duplicateOps,
  fitViewport,
  groupOps,
  groupStyleOps,
  lockOps,
  openingViewport,
  pasteOps,
  restackOps,
  restoreProportionsChanges,
  toggleTagOps,
  topZ,
  ungroupOps,
  unionRect,
} from '@/state/commands';
import {
  addressKind,
  carriesAddress,
  dataUrlFile,
  droppedAddresses,
  droppedLinks,
} from '@/state/dropped';
import { type HistoryEntry, prepareCommand } from '@/state/history';
import { useBoardFilter } from '@/state/useBoardFilter';
import { useVstStore } from '@/state/vstStore';
import { useAppearance } from '@/ui/appearance';
import { Icon } from '@/ui/Icon';
import { reducedMotion } from '@/ui/motion';
import { useProximityReveal } from '@/ui/useProximityReveal';
import { useVst } from '@/vst/useVst';

/** How long a deselected colour wheel eases back into its canvas picture
 *  (index.css tool-out). */
const WHEEL_LEAVE_MS = 240;

type HealthState =
  | { kind: 'loading' }
  | { kind: 'ok'; health: HealthStatus }
  | { kind: 'error'; message: string };

// Dev-only components live in src/dev/ and may land after this file; resolve
// them via glob so the build works whether or not they exist yet.
type DevComponentProps = { count?: number };
type DevComponent = ComponentType<DevComponentProps>;
type DevModule = Record<string, DevComponent | undefined>;

function lazyDevComponent(
  loader: (() => Promise<DevModule>) | undefined,
  exportName: string,
): ComponentType<DevComponentProps> | null {
  if (!loader) return null;
  return lazy(async () => {
    const module = await loader();
    const component = module.default ?? module[exportName];
    if (!component) throw new Error(`dev module loaded but has no ${exportName} export`);
    return { default: component };
  });
}

const LazyDevBoard = lazyDevComponent(
  import.meta.glob<DevModule>('/src/dev/DevBoard.tsx')['/src/dev/DevBoard.tsx'],
  'DevBoard',
);
const LazyFpsHud = lazyDevComponent(
  import.meta.glob<DevModule>('/src/dev/FpsHud.tsx')['/src/dev/FpsHud.tsx'],
  'FpsHud',
);

export default function App() {
  const devBoardCount = import.meta.env.DEV ? parseDevBoardCount(window.location.pathname) : null;
  if (devBoardCount !== null) {
    return (
      <Suspense fallback={<div className="canvas-status">Loading dev board…</div>}>
        {LazyDevBoard ? (
          <LazyDevBoard count={devBoardCount} />
        ) : (
          <div className="canvas-status">Dev board component not available in this build.</div>
        )}
      </Suspense>
    );
  }
  return <BoardApp />;
}

function parseDevBoardCount(pathname: string): number | null {
  const match = /^\/dev\/board\/(\d+)/.exec(pathname);
  const count = Number.parseInt(match?.[1] ?? '', 10);
  return Number.isFinite(count) ? count : null;
}

function BoardApp() {
  const canvasHost = useRef<HTMLDivElement>(null);
  const boardCanvas = useRef<BoardCanvas | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // "Open board file…" in the browser (the desktop uses its own dialog).
  const boardFileInput = useRef<HTMLInputElement>(null);
  // The open board's .ref file (desktop), polled while the board is open.
  const [boardFile, setBoardFile] = useState<BoardFileStatus | null>(null);
  // Search opens where it was asked for (right-click point / cursor).
  const [searchAt, setSearchAt] = useState<{ x: number; y: number } | null>(null);
  // The corner groups hide until the pointer comes near (useProximityReveal).
  const boardCorner = useRef<HTMLDivElement>(null);
  const windowCorner = useRef<HTMLDivElement>(null);
  const [health, setHealth] = useState<HealthState>({ kind: 'loading' });
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Files dragged over the window (drop feedback); a counter, because
  // dragenter/leave fire for every child the drag crosses.
  const [fileDrag, setFileDrag] = useState(0);
  const [bindingsDismissed, setBindingsDismissed] = useState(false);
  // A quiet confirmation (e.g. what an imported board brought across).
  const [notice, setNotice] = useState<{ title: string; message?: string } | null>(null);
  // Updates (installed desktop app): one quiet check shortly after startup;
  // a newer release shows as a toast, installed only when asked.
  const update = useUpdates();
  useEffect(() => {
    if (!canUpdate()) return;
    const timer = window.setTimeout(() => void useUpdates.getState().check(true), 4000);
    return () => window.clearTimeout(timer);
  }, []);
  // A short confirmation ("Copied #3B82C4") that clears itself.
  const flashTimer = useRef<number | null>(null);
  const flash = (title: string) => {
    setNotice({ title });
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => {
      flashTimer.current = null;
      setNotice((current) => (current?.title === title ? null : current));
    }, 1800);
  };
  // Palette gestures the canvas and the selection shell hand over (read
  // at the time, from the latest render).
  const paletteClickRef = useRef<(nodeId: string, clientX: number, clientY: number) => void>(
    () => undefined,
  );
  const swatchPressRef = useRef<(event: PointerEvent) => boolean>(() => false);
  // What the server says of the plugin host (vst/useVst.ts), handed over
  // by the board socket.
  const vstEventRef = useRef<(kind: string, payload: unknown) => void>(() => undefined);
  // The camera's moves go to the plugins too: a camera brought to a plugin
  // stays on it until the camera is taken somewhere else (vst/useVst.ts).
  const vstCameraRef = useRef<(source?: 'pan' | 'zoom' | 'release' | 'window') => void>(
    () => undefined,
  );
  const [pullGhost, setPullGhost] = useState<{ hex: string; x: number; y: number } | null>(null);
  const [healthDismissed, setHealthDismissed] = useState(false);
  const theme = useAppearance((state) => state.resolved);
  const glass = useAppearance((state) => state.glass);
  // Unified selection: items and notes share one id list (mixed multi-select
  // works); the noteIds set below routes persistence per kind.
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  // The note currently in text-edit mode (§4 RULE 2 — double-click only).
  const [noteEditingId, setNoteEditingId] = useState<string | null>(null);
  /** Phase 11 live mode: the video/audio item whose player is mounted. */
  /** A media item that should start playing once its player mounts. */
  const [autoPlayId, setAutoPlayId] = useState<string | null>(null);
  /** The selected player's controls (double-click / Play toggle it). */
  const mediaHandle = useRef<MediaHandle | null>(null);
  // The YouTube item playing (its embed over it), and its handle.
  const [liveYoutubeId, setLiveYoutubeId] = useState<string | null>(null);
  const youtubeHandle = useRef<YoutubeHandle | null>(null);
  /** Media items that keep their player (most recent first): deselecting
   *  pauses rather than tears down, so position survives a reselect. */
  const [residentMedia, setResidentMedia] = useState<string[]>([]);
  // §6 RULE 2: the group drilled into by double-click — its members select
  // and transform individually until Escape or an empty-canvas click.
  const [drillGroupId, setDrillGroupId] = useState<string | null>(null);
  // §5B Crop mode: the image whose frame the 8 zones currently crop.
  const [cropNodeId, setCropNodeId] = useState<string | null>(null);
  // Orbit mode: the selected 3D model whose camera presses turn (double-
  // click it). A new session = a new undo entry.
  const [orbit, setOrbit] = useState<{ id: string; session: string } | null>(null);
  // Texture import: the picker, and which channel of which models it fills.
  const textureInput = useRef<HTMLInputElement>(null);
  const fontInput = useRef<HTMLInputElement>(null);
  /** The notes a font being picked is for. */
  const pendingFont = useRef<string[]>([]);
  const pendingTexture = useRef<{ channel: TextureChannel; ids: string[] } | null>(null);
  // A model's view while a gesture changes it (orbit, Alt+drag, the sun
  // trackball): the canvas renders it live and the gizmo follows it.
  const [modelPreview, setModelPreview] = useState<{ id: string; settings: ModelSettings } | null>(
    null,
  );
  const previewModel = (id: string, settings: ModelSettings | null) => {
    boardCanvas.current?.setModelPreview(id, settings);
    setModelPreview(settings ? { id, settings } : null);
  };
  const drillRef = useRef(drillGroupId);
  drillRef.current = drillGroupId;
  const groupOfRef = useRef<(nodeId: string) => string | null>(() => null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  // Live transform-shell preview (nodeId → patch). Feeds the canvas too: the
  // shell never mutates canvas nodes itself.
  const [previewPatches, setPreviewPatches] = useState<Record<string, NodePatch>>({});
  // Live canvas-controller drag positions. The canvas already paints these
  // (it mutates its nodes in place), so they feed DOM chrome only.
  const [dragPreview, setDragPreview] = useState<Record<string, NodePatch>>({});
  // Alignment guides while a Shift+Space snap-move is in progress.
  const [guides, setGuides] = useState<Guide[]>([]);
  // Target camera (saves, view manager). DOM overlays never read this: they
  // follow the camera Pixi painted (canvas/renderedCamera.ts).
  const [viewport, setViewport] = useState<ViewportState>({ x: 0, y: 0, zoom: 1 });
  // §5B context menu: what was right-clicked, and where.
  const [menu, setMenu] = useState<{
    kind: 'selection' | 'canvas';
    client: { x: number; y: number };
    world: { x: number; y: number };
  } | null>(null);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  // Board clipboard (Ctrl+C/X): whole records plus the marker we left on the
  // OS clipboard to recognise our own paste.
  const clipboardRef = useRef<{ clip: Clipboard; marker: string } | null>(null);
  // Last pointer position over the board (client px) — pastes land there.
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  // Right-press origin, in SCREEN px: a right-drag past the click epsilon is
  // not a click, so it must not open the menu (testing §2B context menu vs
  // move window). Screen, not client: moving the window keeps the pointer
  // still relative to the page.
  const rightPress = useRef<{ x: number; y: number } | null>(null);
  // Double-click zoom on an image toggles back to the camera it came from.
  const zoomReturn = useRef<{ nodeId: string; viewport: ViewportState } | null>(null);
  // Consecutive nudges of the same selection coalesce into one undo entry.
  const coalesce = useRef<{ key: string; at: number; entry: HistoryEntry } | null>(null);
  const socket = useRef<BoardSync | null>(null);
  const batchQueue = useRef<BatchQueue | null>(null);
  const viewportSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitItemChanges = useRef<(changes: NodeChange[]) => void>(() => undefined);
  // Kind-routing commit: items go through batch update ops, notes through
  // put_note upserts — one command, one undo entry (history.ts).
  const commitNodeChanges = useRef<
    (changes: NodeChange[], label?: string, coalesceKey?: string) => void
  >(() => undefined);
  // The ONE command pipeline: every board mutation (both kinds) goes through
  // prepareCommand → WS/REST batch + optimistic apply → undo stack.
  const commitBoardOps = useRef<
    (ops: BatchRequestOp[], label: string, coalesceKey?: string) => void
  >(() => undefined);
  const undoStack = useRef<HistoryEntry[]>([]);
  const redoStack = useRef<HistoryEntry[]>([]);
  const undoRef = useRef<() => void>(() => undefined);
  const redoRef = useRef<() => void>(() => undefined);
  // Set on each render; the canvas callback can call it to raise a clicked
  // node to the top of its layer's paint order (items via set_z, notes via
  // z_index — persistence stays per-kind until the protocol unifies).
  const bringNodeToFrontRef = useRef<(nodeId: string) => void>(() => undefined);
  const boards = useBoardStore((state) => state.boards);
  const snapshot = useBoardStore((state) => state.snapshot);
  const activeBoardId = useBoardStore((state) => state.activeBoardId);
  const loading = useBoardStore((state) => state.loading);
  const busy = useBoardStore((state) => state.busy);
  const error = useBoardStore((state) => state.error);
  const clearError = useBoardStore((state) => state.clearError);
  const loadBoards = useBoardStore((state) => state.loadBoards);
  const openBoard = useBoardStore((state) => state.openBoard);
  const createAndOpenBoard = useBoardStore((state) => state.createAndOpenBoard);
  /** A board asked for (the menu, the first-run target): on the desktop,
   *  where its .ref file goes first — cancelling makes no board. */
  const newBoard = async (name: string) => {
    if (!isDesktop) {
      await createAndOpenBoard(name);
      return;
    }
    const current = await fetchBoardsFolder().catch(() => ({ folder: null }));
    const folder = await chooseFolder(
      'Where should this board’s file go?',
      current.folder ?? undefined,
    );
    if (folder) await createAndOpenBoard(name, folder);
  };
  const renameBoard = useBoardStore((state) => state.renameBoard);
  const deleteBoard = useBoardStore((state) => state.deleteBoard);
  const ingest = useBoardStore((state) => state.ingest);
  const ingestUrls = useBoardStore((state) => state.ingestUrls);
  const addBlobs = useBoardStore((state) => state.addBlobs);
  const importBoard = useBoardStore((state) => state.importBoard);
  const openBoardFile = useBoardStore((state) => state.openBoardFile);
  // .ref files opened from Explorer: at launch (?open=), and while running
  // (a second launch hands its file over — src-tauri).
  useEffect(() => {
    const launched = takeLaunchBoardFile();
    if (launched) void openBoardFile(launched);
    return onBoardFileOpened((path) => void openBoardFile(path));
  }, [openBoardFile]);
  const saveViewport = useBoardStore((state) => state.saveViewport);
  /** The camera things arrive under: painted zoom + the view's size. */
  const arrivalCamera = (): Camera => {
    const host = canvasHost.current;
    return {
      zoom: renderedCamera.get().zoom,
      width: host?.clientWidth ?? 0,
      height: host?.clientHeight ?? 0,
    };
  };
  /** A new note, sized to the camera: its box and text look the same on
   *  screen at any zoom (text scale = 1 / zoom). */
  const addNote = (at: { x: number; y: number }) => {
    if (!activeBoardId || !snapshot) return;
    const maxZ = topZ(snapshot);
    const now = Date.now();
    const zoom = arrivalCamera().zoom || 1;
    const scale = 1 / zoom;
    const note: Note = {
      id: crypto.randomUUID(),
      board_id: activeBoardId,
      x: at.x,
      y: at.y,
      width: 280 * scale,
      height: 180 * scale,
      rotation: 0,
      z_index: maxZ + 1,
      content_json: Math.abs(scale - 1) < 1e-6 ? { text: 'New note' } : { text: 'New note', scale },
      bg_color: null,
      opacity: 1,
      created_at: now,
      updated_at: now,
    };
    commitBoardOps.current([{ kind: 'put_note', op_id: crypto.randomUUID(), note }], 'Add note');
    setSelectedNodeIds([note.id]);
  };
  // §4 RULE 4 — text edits commit ONCE on editing exit, as a single undo
  // entry (text and any §4 RULE 6 auto-grow together). No change → no op.
  const saveNote = (noteId: string, content: string, height: number) => {
    const note = snapshot?.notes.find((candidate) => candidate.id === noteId);
    if (!note) return;
    const current = (note.content_json as { text?: unknown })?.text;
    if (current === content && note.height === height) return;
    // YouTube links typed into a note become videos: a note that is only
    // the link becomes the video; links among other words get a video
    // each under the note — once (the note keeps which it has embedded).
    const previous = (note.content_json as { embedded?: unknown }).embedded;
    const embedded = Array.isArray(previous) ? previous.filter((id) => typeof id === 'string') : [];
    const only = features.youtube && current !== content ? onlyLink(content) : null;
    const fresh =
      features.youtube && current !== content && !only
        ? youtubeLinks(content).filter((link) => !embedded.includes(link.id))
        : [];
    const saved = {
      ...note,
      // Keep every other content key (an imported note's text scale).
      content_json: {
        ...(note.content_json as object),
        text: content,
        ...(fresh.length > 0 ? { embedded: [...embedded, ...fresh.map((link) => link.id)] } : {}),
      },
      height,
      updated_at: Date.now(),
    };
    commitBoardOps.current(
      [{ kind: 'put_note', op_id: crypto.randomUUID(), note: saved }],
      'Edit note',
    );
    if (only) void actionsRef.current.embedVideos([only], { note: saved, replace: true });
    else if (fresh.length > 0) void actionsRef.current.embedVideos(fresh, { note: saved });
  };
  const createTag = useBoardStore((state) => state.createTag);
  const renameTag = useBoardStore((state) => state.renameTag);
  const deleteTag = useBoardStore((state) => state.deleteTag);
  const applyOps = useBoardStore((state) => state.applyOps);

  const snapshotItems = snapshot?.items;
  const noteIds = useMemo(
    () => new Set(snapshot?.notes.map((note) => note.id) ?? []),
    [snapshot?.notes],
  );
  const primaryNodeId = selectedNodeIds[0] ?? null;
  const selectedNoteId =
    selectedNodeIds.length === 1 && primaryNodeId && noteIds.has(primaryNodeId)
      ? primaryNodeId
      : null;
  /** A text slider being dragged in the menu: the selected notes show it,
   *  and letting go saves it. */
  const [notePreview, setNotePreview] = useState<NotePreview | null>(null);
  // Notes keep a live preview while either the shell or the controller drags.
  const renderedNotes = useMemo(
    () =>
      snapshot?.notes.map((note) => {
        const preview = previewPatches[note.id] ?? dragPreview[note.id];
        // Live: shrinking a note onto its text scales the text (noteWithResize).
        const resized = noteWithResize(note, preview);
        if (!notePreview?.ids.includes(note.id)) return resized;
        return {
          ...resized,
          content_json: restyled(resized.content_json, notePreview.style ?? {}),
          opacity: notePreview.opacity ?? resized.opacity,
        };
      }) ?? [],
    [snapshot?.notes, previewPatches, dragPreview, notePreview],
  );
  // Fonts the user added: the board's own load with it, and text redraws as
  // each arrives.
  const fontsLoaded = useFonts((state) => state.loaded);
  const addedFonts = useFonts((state) => state.added);
  const boardFonts = useMemo(() => {
    const fonts = new Map<string, CustomFont>();
    for (const note of snapshot?.notes ?? []) {
      const { font } = noteStyle(note.content_json);
      if (typeof font !== 'string') fonts.set(font.family, font);
    }
    return [...fonts.values()];
  }, [snapshot?.notes]);
  useEffect(() => {
    void ensureFonts(boardFonts);
  }, [boardFonts]);
  // The selected note reads from the LIVE (previewed) list so the transform
  // shell and the note body always match what the user is dragging.
  const selectedNote = selectedNoteId
    ? (renderedNotes.find((note) => note.id === selectedNoteId) ?? null)
    : null;
  const noteEditing = selectedNote !== null && noteEditingId === selectedNote.id;
  const editingNote = noteEditing ? selectedNote : null;
  const [filter, setFilter] = useState<FilterState>(emptyFilter);
  // Phase 6: text (FTS5), tag, colour and duplicate filtering — one tested
  // hook (state/useBoardFilter.ts). The canvas paints only what matches; the
  // selection chrome keeps tracking every node (boardNodes is unfiltered).
  const filtered = useBoardFilter(snapshot, filter);
  const renderedItems = useMemo(
    () =>
      Object.keys(previewPatches).length === 0
        ? filtered.items
        : filtered.items.map((item) => itemWithPatch(item, previewPatches[item.id])),
    [filtered.items, previewPatches],
  );
  const filteredNoteIds = useMemo(
    () => new Set(filtered.notes.map((note) => note.id)),
    [filtered.notes],
  );
  const canvasNotes = useMemo(
    () => renderedNotes.filter((note) => filteredNoteIds.has(note.id)),
    [renderedNotes, filteredNoteIds],
  );
  // Everything on the board, as saved: its own scale (the zoom that shows
  // all of it, in this window) is what drawn lines measure their joints and
  // handles against.
  const extent = useMemo(() => (snapshot ? boardExtent(snapshot) : null), [snapshot]);
  const extentRef = useRef(extent);
  extentRef.current = extent;
  const boardScale = () => {
    const host = canvasHost.current;
    return host ? boardZoom(extentRef.current, host.clientWidth, host.clientHeight) : 1;
  };
  const boardScaleRef = useRef(boardScale);
  boardScaleRef.current = boardScale;

  // The control scheme is data: apply the user's bindings.toml (if any)
  // over the defaults before any input arrives.
  const [bindingsError, setBindingsError] = useState<string | null>(null);
  useEffect(() => {
    fetchBindingsOverride()
      .then((toml) => setBindingsError(applyBindingsOverride(toml)))
      .catch(() => undefined); // no override reachable: defaults stand
  }, []);

  const connectRef = useRef<() => void>(() => undefined);
  connectRef.current = () => {
    setHealth({ kind: 'loading' });
    setHealthDismissed(false);
    fetchHealth()
      .then((result) => {
        setHealth({ kind: 'ok', health: result });
        return createSession().then(() => loadBoards());
      })
      .catch((caught: unknown) => {
        setHealth({
          kind: 'error',
          message: caught instanceof Error ? caught.message : 'Backend unreachable',
        });
      });
  };
  useEffect(() => connectRef.current(), []);

  // The desktop backdrop material follows the glass preference.
  useEffect(() => setNativeGlass(glass), [glass]);

  useEffect(() => {
    if (!activeBoardId) return;
    const sync = new BoardSync({
      boardId: activeBoardId,
      clientId: CLIENT_ID,
      onPosterReady: () => boardCanvas.current?.clearTextureFailures(),
      onJob: (kind, payload) => vstEventRef.current(kind, payload),
    });
    socket.current = sync;
    const queue = new BatchQueue(activeBoardId, CLIENT_ID);
    batchQueue.current = queue;
    return () => {
      sync.close();
      if (socket.current === sync) socket.current = null;
      queue.dispose();
      if (batchQueue.current === queue) batchQueue.current = null;
    };
  }, [activeBoardId]);

  useEffect(() => {
    if (!canvasHost.current) return;
    const canvas = new BoardCanvas({
      boardZoom: () => boardScaleRef.current(),
      onViewportChange: (viewport, source) => {
        // The target camera is only read by saves and the view manager, so a
        // pan updates it once on release instead of re-rendering per move
        // (overlays follow the rendered camera, not this) — nor does the
        // window's own edge being dragged.
        if (source !== 'pan' && source !== 'window') setViewport(viewport);
        vstCameraRef.current(source);
        if (viewportSaveTimer.current) clearTimeout(viewportSaveTimer.current);
        viewportSaveTimer.current = setTimeout(() => {
          void saveViewport(viewport);
        }, 250);
      },
      // Commit synchronously inside the canvas tick: Pixi paints this frame
      // with this camera, so the DOM chrome must commit before the same paint
      // — a normally-scheduled update lands a frame late and the outline
      // trails the canvas while easing.
      onRenderedViewportChange: (rendered) => flushSync(() => renderedCamera.set(rendered)),
      onSelectionChange: (nodeId) => {
        // Selecting outside the drilled group leaves it.
        if (!nodeId || groupOfRef.current(nodeId) !== drillRef.current) setDrillGroupId(null);
        setSelectedNodeIds(nodeId ? [nodeId] : []);
        setNoteEditingId(null);
        setPreviewPatches({});
        setDragPreview({});
        if (nodeId) bringNodeToFrontRef.current(nodeId);
      },
      onSelectionToggle: (nodeId) => {
        setNoteEditingId(null);
        setSelectedNodeIds((previous) =>
          previous.includes(nodeId)
            ? previous.filter((id) => id !== nodeId)
            : [...previous, nodeId],
        );
      },
      onMultiSelectChange: (ids) => {
        setSelectedNodeIds(ids);
        setNoteEditingId(null);
        setPreviewPatches({});
        setDragPreview({});
      },
      onClearSelection: () => {
        setDrillGroupId(null);
        setSelectedNodeIds([]);
        setNoteEditingId(null);
        setPreviewPatches({});
        setDragPreview({});
      },
      onHoverChange: (nodeId) => setHoveredNodeId(nodeId),
      onDoubleClick: (nodeId) => doubleClickRef.current(nodeId),
      // The controller mutates canvas-side node objects during a drag; DOM
      // chrome (selection outline, notes) needs the live positions relayed.
      onGuides: setGuides,
      onDragPreview: (changes) => {
        setDragPreview(Object.fromEntries(changes.map((change) => [change.id, change.patch])));
      },
      onNodesChange: (changes) => {
        commitNodeChanges.current(changes);
        setDragPreview({});
      },
      onMoveWindow: (event) => {
        beginWindowMove(event, RIGHT_CLICK_EPSILON_PX);
      },
      onNodeClick: (nodeId, clientX, clientY) => paletteClickRef.current(nodeId, clientX, clientY),
      onSwatchPress: (event) => swatchPressRef.current(event),
      onPdfInfo: (hash, info) => pdfInfoRef.current(hash, info),
      onDraw: (drawn) => drawRef.current(drawn),
      snapToGrid: false,
    });
    boardCanvas.current = canvas;
    canvas.setZoomSpeed(useAppearance.getState().zoomSpeed);
    canvas.setWindowResizeMode(useAppearance.getState().windowResize);
    canvas.setFrameCap(useAppearance.getState().frameCap);
    void canvas.mount(canvasHost.current);
    return () => {
      if (viewportSaveTimer.current) clearTimeout(viewportSaveTimer.current);
      canvas.destroy();
      boardCanvas.current = null;
    };
  }, [saveViewport]);

  // Window edge drag (Settings), live.
  const windowResize = useAppearance((state) => state.windowResize);
  useEffect(() => {
    boardCanvas.current?.setWindowResizeMode(windowResize);
  }, [windowResize]);
  // Frame-rate cap (Settings, a testing aid), live.
  const frameCap = useAppearance((state) => state.frameCap);
  useEffect(() => {
    boardCanvas.current?.setFrameCap(frameCap);
  }, [frameCap]);
  // Scroll zoom speed (Settings), live.
  const zoomSpeed = useAppearance((state) => state.zoomSpeed);
  useEffect(() => {
    boardCanvas.current?.setZoomSpeed(zoomSpeed);
  }, [zoomSpeed]);
  // Unfilled notes draw their text in the theme's flip, and the colour
  // wheel is theme glass: repaint on a switch — and once an added font is in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: repaint triggers
  useEffect(() => {
    boardCanvas.current?.redraw();
  }, [theme, glass, fontsLoaded]);

  // Copy / cut / paste ride the platform's own clipboard events (Ctrl/Cmd+C,
  // X, V): they carry clipboard data synchronously and need no permission.
  // Copying puts a one-off marker on the OS clipboard; a paste whose text is
  // still that marker pastes our items, anything newer (an image copied in a
  // browser) is ingested instead.
  useEffect(() => {
    const typing = (event: Event) =>
      event.target instanceof HTMLElement &&
      !!event.target.closest('input, textarea, [contenteditable="true"]');
    const onCopyOrCut = (event: ClipboardEvent) => {
      if (typing(event) || !actionsRef.current.copy(event.type === 'cut')) return;
      event.clipboardData?.setData('text/plain', clipboardRef.current?.marker ?? '');
      event.preventDefault();
    };
    const onPaste = (event: ClipboardEvent) => {
      if (typing(event)) return;
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (clipboardRef.current && text === clipboardRef.current.marker) {
        event.preventDefault();
        actionsRef.current.pasteClipboard(null);
        return;
      }
      // Phase 11: any file lands on the board (media, documents as cards).
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length > 0) {
        event.preventDefault();
        actionsRef.current.addFiles(files, lastPointer.current);
      }
    };
    window.addEventListener('copy', onCopyOrCut);
    window.addEventListener('cut', onCopyOrCut);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('copy', onCopyOrCut);
      window.removeEventListener('cut', onCopyOrCut);
      window.removeEventListener('paste', onPaste);
    };
  }, []);

  // Restore a board's saved camera ONCE, when it opens. The saved value only
  // flows the other way afterwards: every debounced save echoes back into
  // snapshot.board, and re-applying that echo snapped the eased camera (and
  // jumped it backwards if the user kept panning during the round trip).
  const cameraRestoredFor = useRef<string | null>(null);
  const openedBoard = snapshot?.board;
  useEffect(() => {
    if (!openedBoard || cameraRestoredFor.current === openedBoard.id) return;
    cameraRestoredFor.current = openedBoard.id;
    const saved = savedViewport(openedBoard.viewport_state);
    if (saved) {
      boardCanvas.current?.setViewport(saved);
      setViewport(saved);
      return;
    }
    // Never framed (NULL viewport_state): show the whole board, not the
    // world origin — content left of or above 0,0 would open off-screen.
    const canvas = boardCanvas.current;
    const content = useBoardStore.getState().snapshot;
    const host = canvasHost.current;
    if (!canvas || !content || !host) return;
    // The host, not canvas.size(): Pixi may still be initialising.
    const { clientWidth: width, clientHeight: height } = host;
    const start = openingViewport(boardExtent(content), width, height) ?? {
      x: width / 2,
      y: height / 2,
      zoom: 1,
    };
    canvas.setViewport(start);
    setViewport(start);
  }, [openedBoard]);

  // Blobs by hash: a node's kind (GIF playback, media posters, file cards)
  // and card text come from its blob.
  const lockedGroupIds = useMemo(
    () => new Set(snapshot?.groups.filter((group) => group.locked).map((group) => group.id) ?? []),
    [snapshot?.groups],
  );
  groupOfRef.current = (nodeId) =>
    snapshot?.items.find((item) => item.id === nodeId)?.group_id ?? null;
  const blobsByHash = useMemo(
    () => new Map((snapshot?.blobs ?? []).map((blob) => [blob.hash, blob])),
    [snapshot?.blobs],
  );

  useEffect(() => {
    // What the selection shell's gesture moves: a line moved by one goes
    // where it takes it, not back onto the nodes its ends are joined to.
    boardCanvas.current?.setGesture(new Set(Object.keys(previewPatches)));
    // Notes go in as geometry-only nodes (hit-testing, box select); they
    // keep rendering through the DOM NoteOverlay.
    boardCanvas.current?.update(renderedItems, blobsByHash, canvasNotes, snapshot?.groups);
  }, [renderedItems, blobsByHash, canvasNotes, snapshot?.groups, previewPatches]);

  useEffect(() => {
    boardCanvas.current?.setDrillGroup(drillGroupId);
  }, [drillGroupId]);

  // Unified node view of the board for selection chrome, hover outlines, and
  // group-mate lookup. Unfiltered — the shell tracks selected nodes even
  // when a search filter hides them — with live preview patches merged.
  // Item nodes are built once per snapshot; a live preview (drag, resize)
  // rebuilds only the previewed nodes — rebuilding all 20k per pointermove
  // dropped frames on big boards.
  // Nodes are cached per item object: applyBoardOps keeps unchanged items
  // identical, so a one-item change rebuilds one node, not 20k.
  const nodeCache = useRef(
    new WeakMap<Item, { node: CanvasNode; blob: BlobInfo | undefined; locked: boolean }>(),
  );
  const baseItemNodes = useMemo(() => {
    const byId = new Map<string, { item: Item; node: CanvasNode }>();
    for (const item of snapshotItems ?? []) {
      if (!isBoardItem(item)) continue;
      const withBlob = item;
      const blob = item.blob_hash ? blobsByHash.get(item.blob_hash) : undefined;
      const locked = withBlob.group_id !== null && lockedGroupIds.has(withBlob.group_id);
      let hit = nodeCache.current.get(withBlob);
      if (!hit || hit.blob !== blob || hit.locked !== locked) {
        hit = { node: itemToNode(withBlob, blob, locked), blob, locked };
        nodeCache.current.set(withBlob, hit);
      }
      byId.set(withBlob.id, { item: withBlob, node: hit.node });
    }
    return byId;
  }, [snapshotItems, blobsByHash, lockedGroupIds]);
  const boardNodesById = useMemo(() => {
    const byId = new Map<string, CanvasNode>();
    for (const [id, { node }] of baseItemNodes) byId.set(id, node);
    for (const id of new Set([...Object.keys(previewPatches), ...Object.keys(dragPreview)])) {
      const base = baseItemNodes.get(id);
      if (!base) continue;
      const preview = previewPatches[id] ?? dragPreview[id];
      byId.set(
        id,
        itemToNode(
          itemWithPatch(base.item, preview),
          base.item.blob_hash ? blobsByHash.get(base.item.blob_hash) : undefined,
          base.node.locked,
        ),
      );
    }
    for (const note of renderedNotes) byId.set(note.id, noteToNode(note));
    return byId;
  }, [baseItemNodes, blobsByHash, previewPatches, dragPreview, renderedNotes]);
  // Plugins (VST): the host follows the board's plugin items and cables;
  // ports, plugin windows and their menus (vst/useVst.ts).
  const vst = useVst({
    boardId: snapshot?.board.id ?? null,
    items: snapshotItems,
    canvas: boardCanvas,
    host: canvasHost,
    nodes: boardNodesById,
    unsent: () => batchQueue.current?.unacknowledged().length ?? 0,
    commit: (ops, label) => commitBoardOps.current(ops, label),
    send: (ops) => sendOpsRef.current(ops),
    topZ: () => (snapshot ? topZ(snapshot) : 0),
    select: (ids) => {
      setNoteEditingId(null);
      setSelectedNodeIds(ids);
    },
    selected: () => selectedNodeIds,
    notify: (title, message) => (message ? setNotice({ title, message }) : flash(title)),
  });
  vstEventRef.current = vst.onServerEvent;
  vstCameraRef.current = vst.cameraMoved;
  // A menu or panel that opens may lie over a plugin's live editor, which is
  // a window on top of the page: it is told at once, and makes way.
  const vstPageChanged = useRef(vst.pageChanged);
  vstPageChanged.current = vst.pageChanged;
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the triggers
  useEffect(() => vstPageChanged.current(), [menu, settingsOpen, snapshotsOpen, notice]);
  const orbitCandidate = orbit ? boardNodesById.get(orbit.id) : undefined;
  const orbitNode = orbitCandidate && orbitCandidate.kind === 'model' ? orbitCandidate : null;
  const boardNodes = useMemo(() => [...boardNodesById.values()], [boardNodesById]);
  // A lone selected video/audio item gets its player (custom controls);
  // it lasts while that item stays the one selected node.
  const liveCandidate =
    selectedNodeIds.length === 1 && selectedNodeIds[0]
      ? boardNodesById.get(selectedNodeIds[0])
      : undefined;
  const liveNode =
    liveCandidate && (liveCandidate.kind === 'video' || liveCandidate.kind === 'audio')
      ? liveCandidate
      : null;
  // The playing YouTube item: playing lasts while it stays the lone
  // selection.
  const liveYoutube =
    liveCandidate?.kind === 'youtube' && liveCandidate.id === liveYoutubeId && liveCandidate.youtube
      ? { node: liveCandidate, clip: liveCandidate.youtube }
      : null;
  useEffect(() => {
    if (liveYoutubeId && liveCandidate?.id !== liveYoutubeId) setLiveYoutubeId(null);
  }, [liveYoutubeId, liveCandidate?.id]);
  // A lone selected GIF shows its timeline (the animation is the canvas's).
  const liveGif = liveCandidate?.kind === 'gif' ? liveCandidate : null;
  const gifControls = useMemo<GifControls>(
    () => ({
      state: (id) => boardCanvas.current?.gifState(id) ?? null,
      setPlaying: (id, playing) => boardCanvas.current?.setGifPlaying(id, playing),
      seek: (id, ms) => boardCanvas.current?.seekGif(id, ms),
      seekFrame: (id, index) => boardCanvas.current?.seekGifFrame(id, index),
    }),
    [],
  );
  const drawActive = useDrawTool((state) => state.active);
  const drawStyle = useDrawTool((state) => state.style);
  // A lone selected line shows its joints (not while drawing), where they
  // are drawn now: its joined ends where their nodes put them.
  const liveStroke = useMemo(() => {
    if (drawActive || liveCandidate?.kind !== 'stroke' || !liveCandidate.stroke) return null;
    const boxOf = (id: string) => boardNodesById.get(id) ?? null;
    // Being moved itself, it goes where the gesture takes it (as drawn).
    const moving = new Set([...Object.keys(previewPatches), ...Object.keys(dragPreview)]);
    const stroke = moving.has(liveCandidate.id)
      ? loosened(liveCandidate.stroke, moving)
      : liveCandidate.stroke;
    const joints = pulledJoints(stroke, liveCandidate, boxOf);
    return { node: liveCandidate, stroke, joints, clip: strokeClip(stroke, boxOf) };
  }, [drawActive, liveCandidate, boardNodesById, previewPatches, dragPreview]);
  const drawKey = (bindings().keys.draw_tool?.keys[0] ?? 'P').toUpperCase();
  // A lone selected PDF shows its page bar (the page is the canvas's).
  const livePdf = liveCandidate?.kind === 'pdf' ? liveCandidate : null;
  // Page counts of the documents opened so far, by blob.
  const [pdfPages, setPdfPages] = useState<ReadonlyMap<string, number>>(() => new Map());
  // "Go to Page…" from the menu: opens the page bar's page field.
  const [askPage, setAskPage] = useState(0);
  // A document has opened: note its page count, and fit its items' boxes to
  // its first page, once each (an item that has been fitted records the
  // shape). That is no command of the user's: it's never an undo step.
  const pdfInfoRef = useRef<(hash: string, info: PdfInfo) => void>(() => undefined);
  pdfInfoRef.current = (hash, info) => {
    setPdfPages((current) =>
      current.get(hash) === info.pages ? current : new Map(current).set(hash, info.pages),
    );
    const ops: BatchRequestOp[] = [];
    for (const item of snapshot?.items ?? []) {
      if (item.blob_hash !== hash || pdfState(item.metadata).aspect !== null) continue;
      const box = fittedBox(item, info.aspect);
      ops.push({
        kind: 'update',
        op_id: crypto.randomUUID(),
        item_id: item.id,
        fields: { ...(box ?? {}), metadata: { pdf: { aspect: info.aspect } } },
      });
    }
    if (ops.length > 0) sendOpsRef.current(ops);
  };
  // The draw tool: on, the canvas draws instead of selecting (and shows a
  // crosshair); the style is the next line's.
  useEffect(() => {
    boardCanvas.current?.setDrawTool(drawActive ? drawStyle : null);
  }, [drawActive, drawStyle]);
  // Putting the tool down leaves nothing selected to draw over.
  useEffect(() => {
    if (!drawActive) return;
    setSelectedNodeIds([]);
    setNoteEditingId(null);
  }, [drawActive]);
  /**
   * A path the draw tool drew. Between two nodes with a "technical"
   * connection (two plugins: a cable), drawing makes that connection —
   * unless the bindings' draw_line role (Shift) was held, which draws the
   * line instead. Otherwise it becomes a line: smoothed (unless the tool's
   * smoothing is off), its joints laid along it, joined to the nodes it was
   * drawn from and to.
   */
  const drawRef = useRef<(drawn: DrawnPath) => void>(() => undefined);
  drawRef.current = (drawn) => {
    if (!activeBoardId || !snapshot) return;
    const { from, to } = drawn;
    const first = drawn.points[0];
    const last = drawn.points.at(-1);
    if (!first || !last) return;
    // A click, not a stroke: nothing.
    const travelled = drawn.points.reduce(
      (sum, point, index) =>
        index === 0
          ? 0
          : sum +
            Math.hypot(
              point.x - (drawn.points[index - 1]?.x ?? point.x),
              point.y - (drawn.points[index - 1]?.y ?? point.y),
            ),
      0,
    );
    if (travelled * drawn.zoom < 4) return;
    if (
      !drawn.drawLine &&
      from &&
      to &&
      from.id !== to.id &&
      from.kind === 'vst' &&
      to.kind === 'vst'
    ) {
      if (!vst.connectDrawn(from.id, to.id)) {
        flash('Those plugins can’t be connected');
      }
      return;
    }
    const style = useDrawTool.getState().style;
    const { joints, bone } = drawnJoints(drawn.points, drawn.zoom, style.smooth, boardScale());
    const fitted = fitBox(joints, style.width);
    const stroke: Stroke = {
      ...style,
      points: fitted.points,
      from: anchorAt(from, joints[0] ?? first),
      to: anchorAt(to, joints.at(-1) ?? last),
      bone,
    };
    const id = crypto.randomUUID();
    const arrow = style.end === 'arrow' || style.start === 'arrow';
    commitBoardOps.current(
      [
        {
          kind: 'restore_item',
          op_id: crypto.randomUUID(),
          tag_ids: [],
          item: toolItem({
            id,
            boardId: activeBoardId,
            type: STROKE_TYPE,
            ...fitted.box,
            zIndex: topZ(snapshot) + 1,
            metadata: { stroke: strokeMetadata(stroke) },
          }),
        },
      ],
      arrow ? 'Draw Arrow' : 'Draw Line',
    );
  };
  // Selecting a media item makes it resident (a small LRU of players).
  useEffect(() => {
    if (!liveNode) return;
    const id = liveNode.id;
    setResidentMedia((current) =>
      current[0] === id
        ? current
        : [id, ...current.filter((other) => other !== id)].slice(0, MAX_RESIDENT_MEDIA),
    );
  }, [liveNode]);
  /** Double-click / Play: toggle the item's playback, selecting it (and
   *  starting it) first when it isn't the live one yet. */
  const playMediaRef = useRef<(nodeId: string) => void>(() => undefined);
  playMediaRef.current = (nodeId) => {
    // A YouTube video plays in its embed: start it (selecting it), or play
    // and pause the one playing.
    if (boardNodesById.get(nodeId)?.kind === 'youtube') {
      if (liveYoutube?.node.id === nodeId && youtubeHandle.current) {
        youtubeHandle.current.toggle();
        return;
      }
      setNoteEditingId(null);
      setSelectedNodeIds([nodeId]);
      setLiveYoutubeId(nodeId);
      return;
    }
    // A GIF plays on the canvas: pause or play it there, and select it so
    // its timeline shows.
    if (boardNodesById.get(nodeId)?.kind === 'gif') {
      const gif = gifControls.state(nodeId);
      if (gif) gifControls.setPlaying(nodeId, !gif.playing);
      if (selectedNodeIds.length !== 1 || selectedNodeIds[0] !== nodeId) {
        setNoteEditingId(null);
        setSelectedNodeIds([nodeId]);
      }
      return;
    }
    if (liveNode?.id === nodeId && mediaHandle.current) {
      mediaHandle.current.toggle();
      return;
    }
    setNoteEditingId(null);
    setSelectedNodeIds([nodeId]);
    setAutoPlayId(nodeId);
  };
  const selectedNodes = useMemo(
    () =>
      selectedNodeIds
        .map((id) => boardNodesById.get(id))
        .filter((node): node is CanvasNode => !!node),
    [selectedNodeIds, boardNodesById],
  );
  // §6 RULE 1: a grouped node selects its group as one unit — the shell
  // frames and transforms the selection plus every group-mate.
  const shellNodes = useMemo(() => {
    const groupIds = new Set(
      selectedNodes
        .map((node) => node.groupId)
        .filter((id): id is string => id !== null && id !== drillGroupId),
    );
    if (groupIds.size === 0) return selectedNodes;
    const selectedIdSet = new Set(selectedNodeIds);
    const mates = boardNodes.filter(
      (node) => node.groupId && groupIds.has(node.groupId) && !selectedIdSet.has(node.id),
    );
    return [...selectedNodes, ...mates];
  }, [selectedNodes, selectedNodeIds, boardNodes, drillGroupId]);
  /** The lone selected colour wheel (its live controls) and the board's
   *  wheel, if it has one (the corner button summons it). */
  const loneWheel =
    shellNodes.length === 1 && shellNodes[0]?.kind === 'colorwheel' ? shellNodes[0] : null;
  const wheelNode = boardNodes.find((node): node is SpriteNode => node.kind === 'colorwheel');
  /** Its live panel shows unless it's zoomed far out (then the canvas
   *  picture stays, and a press anywhere on it moves it). */
  // (A boolean off the painted camera: App re-renders only on a crossing.)
  const wheelZoomedIn = useSyncExternalStore(
    renderedCamera.subscribe,
    () => !!loneWheel && wheelDetail(loneWheel.width * renderedCamera.get().zoom) !== 'minimal',
  );
  const liveWheel = wheelZoomedIn ? loneWheel : null;
  const liveWheelId = liveWheel?.id ?? null;
  // Deselected (or zoomed far out), the panel stays a moment to ease back
  // into the canvas picture (index.css .leaving), then the canvas draws it.
  const [leavingWheelId, setLeavingWheelId] = useState<string | null>(null);
  const shownWheelId = useRef<string | null>(null);
  useEffect(() => {
    const previous = shownWheelId.current;
    shownWheelId.current = liveWheelId;
    if (liveWheelId || !previous || reducedMotion()) {
      setLeavingWheelId(null);
      return;
    }
    setLeavingWheelId(previous);
    const timer = window.setTimeout(() => setLeavingWheelId(null), WHEEL_LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [liveWheelId]);
  const leavingWheel =
    !liveWheel && leavingWheelId ? boardNodesById.get(leavingWheelId) : undefined;
  const panelWheel =
    liveWheel ?? (leavingWheel?.kind === 'colorwheel' ? (leavingWheel as SpriteNode) : null);
  const panelWheelId = panelWheel?.id ?? null;
  // The open board's .ref file and whether it's caught up (desktop only —
  // the browser can't keep a file).
  useEffect(() => {
    if (!isDesktop || !activeBoardId) {
      setBoardFile(null);
      return;
    }
    let alive = true;
    const load = () =>
      fetchBoardFile(activeBoardId)
        .then((status) => {
          if (alive) setBoardFile(status);
        })
        .catch(() => undefined);
    void load();
    const timer = window.setInterval(load, 2500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [activeBoardId]);
  // The note being edited is drawn by its DOM editor, not the canvas; the
  // wheel by its glass panel while that's up.
  useEffect(() => {
    boardCanvas.current?.setHiddenNode(noteEditing ? noteEditingId : panelWheelId);
  }, [noteEditing, noteEditingId, panelWheelId]);
  /** The lone selected 3D model (its sun trackball, Alt+drag camera). */
  const loneModel =
    shellNodes.length === 1 && shellNodes[0]?.kind === 'model' ? shellNodes[0] : null;
  // §6 RULE 3: a locked group at group level (not drilled into) is frozen.
  const shellLocked = shellNodes.some((node) => node.locked && node.groupId !== drillGroupId);

  // Send a batch (WS first, REST fallback) + optimistic local apply. Shared
  // by fresh commands and undo/redo replays.
  const sendOps = (ops: BatchRequestOp[]) => {
    if (!activeBoardId || !snapshot || ops.length === 0) return;
    // Optimistic apply now; the queue delivers in order, one batch at a time.
    applyOps(ops);
    batchQueue.current?.submit(ops);
  };
  // Dropped files are placed through the same queue — read at arrival time
  // (a first drop opens its board while the upload is on its way).
  const sendOpsRef = useRef(sendOps);
  sendOpsRef.current = sendOps;
  const placeDropped = (ops: BatchRequestOp[]) => sendOpsRef.current(ops);

  commitBoardOps.current = (ops, label, coalesceKey) => {
    if (!snapshot) return;
    // prepareCommand computes inverse ops against the CURRENT snapshot and
    // drops no-op ops from the forward set. If a referenced row vanished
    // mid-gesture (raced remote delete), commit without a history entry.
    let entry: HistoryEntry | null = null;
    try {
      entry = prepareCommand(snapshot, ops, label);
    } catch {
      entry = null;
    }
    const forward = entry ? entry.forward : ops;
    sendOps(forward);
    if (!entry || entry.forward.length === 0) return;
    const now = Date.now();
    const previous = coalesce.current;
    if (
      coalesceKey &&
      previous?.key === coalesceKey &&
      now - previous.at < 800 &&
      undoStack.current.at(-1) === previous.entry
    ) {
      // Same command on the same nodes moments later (held arrow key): one
      // undo entry. Redo lands on the newest absolute positions; undo chains
      // the inverses newest-first — each records only the fields its own
      // step changed, so the first inverse alone can't restore a later axis.
      previous.entry.forward = entry.forward;
      previous.entry.inverse = [...entry.inverse, ...previous.entry.inverse];
      previous.at = now;
      redoStack.current = [];
      return;
    }
    undoStack.current.push(entry);
    redoStack.current = [];
    coalesce.current = coalesceKey ? { key: coalesceKey, at: now, entry } : null;
  };

  // An undo or redo ends a run of one command: the next step is its own
  // (else it would fold into the entry just redone).
  undoRef.current = () => {
    const entry = undoStack.current.pop();
    if (!entry) return;
    coalesce.current = null;
    redoStack.current.push(entry);
    sendOps(entry.inverse);
  };
  redoRef.current = () => {
    const entry = redoStack.current.pop();
    if (!entry) return;
    coalesce.current = null;
    undoStack.current.push(entry);
    sendOps(entry.forward);
  };

  // Selecting a node raises it above EVERYTHING — items and notes share one
  // z space, so an image can come up over a note and vice versa. This is a
  // side effect of selecting, not a user command: it syncs to the server
  // but never becomes an undo entry of its own.
  bringNodeToFrontRef.current = (nodeId) => {
    if (!activeBoardId || !snapshot) return;
    const maxZ = topZ(snapshot);
    const item = snapshot.items.find((candidate) => candidate.id === nodeId);
    const note = snapshot.notes.find((candidate) => candidate.id === nodeId);
    const current = item?.z_index ?? note?.z_index;
    if (current === undefined) return;
    const sharesTop =
      snapshot.items.filter((candidate) => candidate.z_index === maxZ).length +
        snapshot.notes.filter((candidate) => candidate.z_index === maxZ).length >
      1;
    if (current === maxZ && !sharesTop) return;
    if (item) {
      sendOps([
        {
          kind: 'update',
          op_id: crypto.randomUUID(),
          item_id: nodeId,
          fields: { z_index: maxZ + 1 },
        },
      ]);
    } else if (note) {
      sendOps([
        {
          kind: 'put_note',
          op_id: crypto.randomUUID(),
          note: { ...note, z_index: maxZ + 1, updated_at: Date.now() },
        },
      ]);
    }
  };

  // One command for a mixed item+note change set (e.g. a group drag ending
  // with notes in the move set): items update in place, notes upsert whole.
  commitNodeChanges.current = (changes, label = 'Transform selection', coalesceKey) => {
    if (!snapshot) return;
    // A palette dropped at another's end joins it instead of moving (undo
    // restores it where it was: the delete's inverse is the item as it was).
    const join = paletteJoinOps(changes);
    if (join.length > 0) {
      commitBoardOps.current(join, 'Join Palettes', coalesceKey);
      return;
    }
    const ops: BatchRequestOp[] = [];
    // Lines joined to what changed (or changed themselves): rewritten where
    // the change puts them, in the same step.
    const settled = settledStrokes(changes);
    for (const change of changes) {
      if (change.kind === 'item') {
        const fields = itemFields(change.patch);
        const stroke = settled.get(change.id);
        ops.push({
          kind: 'update',
          op_id: crypto.randomUUID(),
          item_id: change.id,
          fields: stroke
            ? { ...fields, ...stroke, metadata: { ...fields.metadata, ...stroke.metadata } }
            : fields,
        });
        settled.delete(change.id);
      } else {
        const note = snapshot.notes.find((candidate) => candidate.id === change.id);
        if (!note) continue;
        ops.push({
          kind: 'put_note',
          op_id: crypto.randomUUID(),
          note: { ...noteWithResize(note, change.patch), updated_at: Date.now() },
        });
      }
    }
    for (const [id, fields] of settled)
      ops.push({ kind: 'update', op_id: crypto.randomUUID(), item_id: id, fields });
    commitBoardOps.current(ops, label, coalesceKey);
  };

  /** The drawn lines a change moves — joined to a node it changes, or
   *  changed themselves — each rewritten where the change puts it: its
   *  joints (bent, grown where pulled long) and an upright box around them. */
  const settledStrokes = (changes: NodeChange[]) => {
    const patches = new Map(changes.map((change) => [change.id, change.patch]));
    const boxOf = (id: string) => {
      const node = boardNodesById.get(id);
      if (!node) return null;
      const patch = patches.get(id) ?? {};
      return {
        x: patch.x ?? node.x,
        y: patch.y ?? node.y,
        width: patch.width ?? node.width,
        height: patch.height ?? node.height,
        rotation: patch.rotation ?? node.rotation,
      };
    };
    // The topmost node at a point that the change doesn't move: what an end
    // of a line moved on its own is put down on.
    const under = (point: { x: number; y: number }) => {
      let best: CanvasNode | null = null;
      for (const candidate of boardNodes) {
        if (candidate.kind === 'stroke' || patches.has(candidate.id)) continue;
        if (best && candidate.zIndex < best.zIndex) continue;
        const { u, v } = pointInBox(candidate, point);
        if (u >= 0 && u <= 1 && v >= 0 && v <= 1) best = candidate;
      }
      return best;
    };
    const moving = new Set(patches.keys());
    const out = new Map<
      string,
      {
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        rotation?: number;
        metadata: Record<string, unknown>;
      }
    >();
    for (const node of boardNodes) {
      if (node.kind !== 'stroke' || !node.stroke) continue;
      const { from, to } = node.stroke;
      const own = patches.has(node.id);
      const touched =
        own || (from !== null && patches.has(from.id)) || (to !== null && patches.has(to.id));
      const box = touched ? boxOf(node.id) : null;
      if (!box) continue;
      const patch = patches.get(node.id) ?? {};
      const placed = { ...box, flipX: patch.flipX ?? node.flipX, flipY: patch.flipY ?? node.flipY };
      // Moved itself: its ends join what they were put down on — the nodes
      // that moved with it keep theirs.
      const stroke = own ? rejoined(node.stroke, placed, moving, under) : node.stroke;
      const next = settledStroke(stroke, placed, boxOf);
      if (next) {
        out.set(node.id, {
          ...next.fields,
          metadata: { stroke: strokeMetadata(next.stroke), flip_x: null, flip_y: null },
        });
      } else if (stroke !== node.stroke) {
        out.set(node.id, { metadata: { stroke: strokeMetadata(stroke) } });
      }
    }
    return out;
  };

  /** Every palette on the board as a box (with live patches applied). */
  const paletteBoxes = (patches: Record<string, NodePatch> = {}): PaletteBox[] =>
    boardNodes
      .filter((node): node is SpriteNode => node.kind === 'palette')
      .map((node) => {
        const patch = patches[node.id] ?? {};
        return {
          id: node.id,
          x: patch.x ?? node.x,
          y: patch.y ?? node.y,
          width: patch.width ?? node.width,
          height: patch.height ?? node.height,
          rotation: patch.rotation ?? node.rotation,
          colors: node.colors ?? [],
        };
      });
  /** A palette moved to the end of another joins it: the other grows by
   *  its colours and the moved one goes (same undo step as the move). */
  const paletteJoinOps = (changes: NodeChange[]): BatchRequestOp[] => {
    const moved = changes.filter(
      (change) =>
        change.kind === 'item' &&
        (change.patch.x !== undefined || change.patch.y !== undefined) &&
        boardNodesById.get(change.id)?.kind === 'palette',
    );
    if (moved.length !== 1 || changes.length !== 1) return [];
    const patches = Object.fromEntries(changes.map((change) => [change.id, change.patch]));
    const boxes = paletteBoxes(patches);
    const box = boxes.find((candidate) => candidate.id === moved[0]?.id);
    if (!box) return [];
    const join = joinTarget(box, boxes, JOIN_DISTANCE_PX / renderedCamera.get().zoom);
    if (!join) return [];
    return [
      {
        kind: 'update',
        op_id: crypto.randomUUID(),
        item_id: join.target.id,
        fields: { ...join.box, metadata: { palette: { colors: join.colors } } },
      },
      { kind: 'delete', op_id: crypto.randomUUID(), item_ids: [box.id] },
    ];
  };

  commitItemChanges.current = (changes) => {
    const ops: BatchRequestOp[] = changes.map(({ id, patch }) => ({
      kind: 'update' as const,
      op_id: crypto.randomUUID(),
      item_id: id,
      fields: patch,
    }));
    commitBoardOps.current(ops, 'Transform items');
  };

  const clearSelectionRef = useRef<() => void>(() => undefined);
  clearSelectionRef.current = () => {
    // Escape leaves a mode before it deselects: the draw tool, crop mode,
    // then a drilled group (§6 RULE 2, back to group level), then the
    // selection.
    if (useDrawTool.getState().active) {
      useDrawTool.getState().setActive(false);
      return;
    }
    if (cropNodeId) {
      setCropNodeId(null);
      return;
    }
    if (orbit) {
      setOrbit(null);
      return;
    }
    if (drillGroupId) {
      setDrillGroupId(null);
      return;
    }
    setSelectedNodeIds([]);
    setNoteEditingId(null);
    setPreviewPatches({});
    setDragPreview({});
  };
  const deleteSelectionRef = useRef<() => void>(() => undefined);
  deleteSelectionRef.current = () => {
    if (!activeBoardId || !snapshot || selectedNodeIds.length === 0) return;
    const itemIds = selectedNodeIds.filter((id) => !noteIds.has(id));
    const deadNoteIds = selectedNodeIds.filter((id) => noteIds.has(id));
    // One batch (and one undo entry): items via the delete op, notes via
    // delete_notes.
    const ops: BatchRequestOp[] = [];
    if (itemIds.length > 0)
      ops.push({ kind: 'delete', op_id: crypto.randomUUID(), item_ids: itemIds });
    if (deadNoteIds.length > 0)
      ops.push({ kind: 'delete_notes', op_id: crypto.randomUUID(), note_ids: deadNoteIds });
    if (ops.length === 0) return;
    clearSelectionRef.current();
    commitBoardOps.current(ops, 'Delete selection');
  };

  // Every board action, shared by the keyboard map and the context menu so a
  // shortcut and its menu entry can never drift apart.
  const selectedItemIds = selectedNodeIds.filter((id) => !noteIds.has(id));
  const selectedNoteRecords =
    snapshot?.notes.filter((note) => selectedNodeIds.includes(note.id)) ?? [];
  const selectedNoteStyles = selectedNoteRecords.map((note) => noteStyle(note.content_json));
  // From the selected nodes, not a scan of every item (20k on big boards).
  const selectionGroupIds = [
    ...new Set(selectedNodes.map((node) => node.groupId).filter((id): id is string => id !== null)),
  ];
  const selectionGrouped = selectionGroupIds.length > 0;
  const selectionGroupStyle = snapshot?.groups.find((group) => group.id === selectionGroupIds[0]);
  const selectionLocked =
    selectionGrouped && selectionGroupIds.every((groupId) => lockedGroupIds.has(groupId));
  /** Upload an image and set it as a texture channel of `ids` (one undo). */
  const addTexture = async (file: File, channel: TextureChannel, ids: string[]) => {
    useBoardStore.setState({ busy: 'Adding texture…' });
    try {
      const { hash } = await uploadTexture(file);
      actions.setModel({ textures: { [channel]: hash } }, 'Texture', ids);
    } catch (reason) {
      useBoardStore.setState({
        error: `Couldn’t add that texture: ${reason instanceof Error ? reason.message : String(reason)}`,
      });
    } finally {
      useBoardStore.setState({ busy: null });
    }
  };
  const actions = {
    escape: () => clearSelectionRef.current(),
    delete: () => deleteSelectionRef.current(),
    undo: () => undoRef.current(),
    redo: () => redoRef.current(),
    selectAll: () => {
      // Everything the canvas currently shows (a search filter narrows it).
      setNoteEditingId(null);
      setSelectedNodeIds([
        ...renderedItems.filter(isBoardItem).map((item) => item.id),
        ...canvasNotes.map((note) => note.id),
      ]);
    },
    group: () => {
      if (snapshot) commitBoardOps.current(groupOps(snapshot, selectedNodeIds), 'Group');
    },
    ungroup: () => {
      if (snapshot) commitBoardOps.current(ungroupOps(snapshot, selectedNodeIds), 'Ungroup');
    },
    duplicate: () => {
      if (!snapshot) return;
      const { ops, ids } = duplicateOps(
        snapshot,
        shellNodes.map((node) => node.id),
        undefined,
        undefined,
        renderedCamera.get().zoom,
      );
      commitBoardOps.current(ops, 'Duplicate');
      setSelectedNodeIds(ids);
    },
    bringToFront: () => {
      if (snapshot) {
        const ids = shellNodes.map((node) => node.id);
        commitBoardOps.current(restackOps(snapshot, ids, 'front'), 'Bring to front');
      }
    },
    sendToBack: () => {
      if (snapshot) {
        const ids = shellNodes.map((node) => node.id);
        commitBoardOps.current(restackOps(snapshot, ids, 'back'), 'Send to back');
      }
    },
    nudge: (dx: number, dy: number, large: boolean) => {
      if (shellNodes.length === 0) return;
      // Screen px, like PureRef: 1px (Shift: 10px) at any zoom.
      const step = (large ? 10 : 1) / renderedCamera.get().zoom;
      const changes: NodeChange[] = shellNodes.map((node) => ({
        id: node.id,
        kind: node.kind === 'note' ? 'note' : 'item',
        patch: { x: node.x + dx * step, y: node.y + dy * step },
      }));
      const key = `nudge:${shellNodes
        .map((node) => node.id)
        .sort()
        .join(',')}`;
      commitNodeChanges.current(changes, 'Nudge', key);
    },
    lock: (locked: boolean) => {
      if (snapshot) {
        commitBoardOps.current(
          lockOps(snapshot, selectedNodeIds, locked),
          locked ? 'Lock group' : 'Unlock group',
        );
      }
    },
    setGroupStyle: (bgColor: string | null, opacity: number) => {
      if (snapshot) {
        commitBoardOps.current(
          groupStyleOps(snapshot, selectedNodeIds, bgColor, opacity),
          'Group colour',
        );
      }
    },
    toggleTag: (tagId: string) => {
      if (snapshot) {
        const ids = shellNodes.map((node) => node.id);
        commitBoardOps.current(toggleTagOps(snapshot, ids, tagId), 'Tag');
      }
    },
    newTag: (name: string) => {
      const existing = snapshot?.tags.find((tag) => tag.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        actionsRef.current.toggleTag(existing.id);
        return;
      }
      // The tag lands in the store first; the next render's actions see it.
      void createTag(name).then((tag) => actionsRef.current.toggleTag(tag.id));
    },
    resetCrop: () => {
      const node = shellNodes[0];
      if (!node || node.kind === 'note') return;
      // Grow the frame far past the image: recrop clamps it to the full
      // source, content staying where it is.
      const reach = { x: node.width / node.crop.w, y: node.height / node.crop.h };
      const huge = {
        x: node.x - reach.x * 2,
        y: node.y - reach.y * 2,
        width: node.width + reach.x * 4,
        height: node.height + reach.y * 4,
        rotation: node.rotation,
      };
      const full = recrop(node, node.crop, { x: node.flipX, y: node.flipY }, huge);
      const { rotation: _rotation, ...frame } = full.box;
      commitNodeChanges.current(
        [{ id: node.id, kind: 'item', patch: { ...frame, crop: full.crop } }],
        'Reset crop',
      );
    },
    /** Open a file item's original: on the desktop in the system's default
     *  app (a PDF in the PDF reader — the window opens no tabs), in the
     *  browser in a new tab (it shows what it can and downloads the rest). */
    openFile: (node: SpriteNode) => {
      // A board file sitting on a board as a card opens as its board.
      const original = new File([], node.label);
      if (isBoardFile(original)) {
        void fetch(blobUrl(node.blobHash, 'full'))
          .then((response) => response.blob())
          .then((bytes) => actionsRef.current.importBoards([new File([bytes], node.label)]));
        return;
      }
      // A plugin file sitting on a board as a card loads as its plugin (the
      // installed one of that name — the card's own bytes are never run).
      if (vst.takesFile(original)) {
        void vst.addFiles([node.label], {
          x: node.x + node.width / 2,
          y: node.y + node.height / 2,
        });
        return;
      }
      if (!opensFilesLocally) {
        window.open(blobUrl(node.blobHash, 'full'), '_blank', 'noopener');
        return;
      }
      openCopy(node.blobHash)
        .then(({ path }) => openInDefaultApp(path))
        .catch((error: unknown) =>
          setNotice({
            title: `Couldn't open ${node.label}`,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
    },
    download: (node: SpriteNode) => {
      const link = document.createElement('a');
      link.href = blobUrl(node.blobHash, 'full');
      link.download = node.label;
      link.click();
    },
    /** Restyle notes (content_json.style; the selected ones, unless given)
     *  as one undo step. The chosen size wins: the box stays, and text past
     *  its bottom clips (resize the note to show it). */
    styleNotes: (
      patch: Partial<NoteStyle>,
      ids: readonly string[] = selectedNoteRecords.map((note) => note.id),
      coalesceKey?: string,
    ) => {
      const now = Date.now();
      const ops: BatchRequestOp[] = (snapshot?.notes ?? [])
        .filter((note) => ids.includes(note.id))
        .map((note) => {
          // An added font brings every file it has by now (a bold added
          // since), so the board carries them all.
          const { font } = { ...noteStyle(note.content_json), ...patch };
          const current = addedFonts.find((added) => sameFont(added, font)) ?? font;
          const content = restyled(note.content_json, { ...patch, font: current });
          return {
            kind: 'put_note' as const,
            op_id: crypto.randomUUID(),
            note: { ...note, content_json: content, updated_at: now },
          };
        });
      if (ops.length > 0) commitBoardOps.current(ops, 'Text style', coalesceKey);
    },
    /** Pick font files; the notes selected now are set in the font. */
    chooseFont: () => {
      pendingFont.current = selectedNoteRecords.map((note) => note.id);
      fontInput.current?.click();
    },
    addFonts: async (files: File[]) => {
      const ids = pendingFont.current;
      try {
        const font = await useFonts.getState().add(files);
        if (font) actionsRef.current.styleNotes({ font }, ids);
      } catch (error) {
        setNotice({
          title: "Couldn't add the font",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    /** The selected notes' fill; null = none (text only, over the board). */
    fillNotes: (fill: string | null) => {
      const now = Date.now();
      const ops: BatchRequestOp[] = selectedNoteRecords.map((note) => ({
        kind: 'put_note' as const,
        op_id: crypto.randomUUID(),
        note: { ...note, bg_color: fill, updated_at: now },
      }));
      if (ops.length > 0) commitBoardOps.current(ops, 'Note fill');
    },
    /** Ctrl/Cmd+B / +I on selected notes: on for all, unless all are on. */
    bold: () =>
      actionsRef.current.styleNotes({
        weight: selectedNoteStyles.every(isBold) ? DEFAULT_NOTE_STYLE.weight : BOLD,
      }),
    italic: () =>
      actionsRef.current.styleNotes({
        italic: !selectedNoteStyles.every((style) => style.italic),
        slant: 0,
      }),
    restoreProportions: () => {
      const changes = restoreProportionsChanges(shellNodes, ({ id }) => {
        const item = snapshot?.items.find((candidate) => candidate.id === id);
        const blob = item?.blob_hash ? blobsByHash.get(item.blob_hash) : undefined;
        return blob?.width && blob.height ? { width: blob.width, height: blob.height } : null;
      });
      if (changes.length > 0) commitNodeChanges.current(changes, 'Restore Proportions');
    },
    /** Merge `patch` into one item's metadata (one undo step). */
    setItemMeta: (id: string, patch: Record<string, unknown>, label: string) => {
      commitBoardOps.current(
        [{ kind: 'update', op_id: crypto.randomUUID(), item_id: id, fields: { metadata: patch } }],
        label,
      );
    },
    /** Patch the board's colour wheel (or the given one). */
    setWheel: (patch: Partial<WheelState>, label: string, id = wheelNode?.id) => {
      if (id) actions.setItemMeta(id, { colorwheel: patch }, label);
    },
    /** The corner button: bring the colour wheel. Not on the board yet: it
     *  arrives at the middle of the view. Off screen: it moves there. On
     *  screen: the view pans to centre it. */
    summonWheel: () => {
      const canvas = boardCanvas.current;
      if (!canvas || !activeBoardId || !snapshot) return;
      const camera = renderedCamera.get();
      const { width, height } = canvas.size();
      const middle = {
        x: (width / 2 - camera.x) / camera.zoom,
        y: (height / 2 - camera.y) / camera.zoom,
      };
      if (!wheelNode) {
        const size = {
          width: WHEEL_SIZE.width / camera.zoom,
          height: WHEEL_SIZE.height / camera.zoom,
        };
        const id = crypto.randomUUID();
        commitBoardOps.current(
          [
            {
              kind: 'restore_item',
              op_id: crypto.randomUUID(),
              tag_ids: [],
              item: toolItem({
                id,
                boardId: activeBoardId,
                type: WHEEL_TYPE,
                x: middle.x - size.width / 2,
                y: middle.y - size.height / 2,
                ...size,
                zIndex: topZ(snapshot) + 1,
                metadata: { colorwheel: DEFAULT_WHEEL },
              }),
            },
          ],
          'Color Wheel',
        );
        setSelectedNodeIds([id]);
        return;
      }
      const bounds = wheelNode.rotatedBounds();
      const view = {
        left: -camera.x / camera.zoom,
        top: -camera.y / camera.zoom,
        right: (width - camera.x) / camera.zoom,
        bottom: (height - camera.y) / camera.zoom,
      };
      const onScreen =
        bounds.right > view.left &&
        bounds.left < view.right &&
        bounds.bottom > view.top &&
        bounds.top < view.bottom;
      if (onScreen) {
        const cx = (bounds.left + bounds.right) / 2;
        const cy = (bounds.top + bounds.bottom) / 2;
        canvas.flyTo({
          x: width / 2 - cx * camera.zoom,
          y: height / 2 - cy * camera.zoom,
          zoom: camera.zoom,
        });
      } else {
        commitBoardOps.current(
          [
            {
              kind: 'update',
              op_id: crypto.randomUUID(),
              item_id: wheelNode.id,
              fields: {
                x: middle.x - wheelNode.width / 2,
                y: middle.y - wheelNode.height / 2,
              },
            },
          ],
          'Bring Color Wheel',
        );
      }
      setSelectedNodeIds([wheelNode.id]);
    },
    /** A palette of `colors` centred at a world point — joining a palette
     *  it lands at the end of, or as a new item (selected). */
    createPalette: (colors: string[], at: { x: number; y: number }, label: string) => {
      if (!activeBoardId || !snapshot || colors.length === 0) return;
      const zoom = renderedCamera.get().zoom;
      const size = paletteSize(colors.length, zoom);
      const id = crypto.randomUUID();
      const box: PaletteBox = {
        id,
        x: at.x - size.width / 2,
        y: at.y - size.height / 2,
        ...size,
        rotation: 0,
        colors,
      };
      const join = joinTarget(box, paletteBoxes(), JOIN_DISTANCE_PX / zoom);
      if (join) {
        commitBoardOps.current(
          [
            {
              kind: 'update',
              op_id: crypto.randomUUID(),
              item_id: join.target.id,
              fields: { ...join.box, metadata: { palette: { colors: join.colors } } },
            },
          ],
          label,
        );
        setSelectedNodeIds([join.target.id]);
        return;
      }
      commitBoardOps.current(
        [
          {
            kind: 'restore_item',
            op_id: crypto.randomUUID(),
            tag_ids: [],
            item: toolItem({
              id,
              boardId: activeBoardId,
              type: PALETTE_TYPE,
              x: box.x,
              y: box.y,
              ...size,
              zIndex: topZ(snapshot) + 1,
              metadata: { palette: { colors } },
            }),
          },
        ],
        label,
      );
      setSelectedNodeIds([id]);
    },
    /** Copy a hex to the clipboard, and say so. */
    copyHex: (hex: string) => {
      void navigator.clipboard?.writeText(hex).catch(() => undefined);
      flash(`Copied ${hex.toUpperCase()}`);
    },
    /** Save a palette to the wheel's library (bringing a wheel if none). */
    addToPalettes: (colors: string[]) => {
      if (!wheelNode) {
        actions.summonWheel();
        // The new wheel is created in the same tick: patch it next frame.
        requestAnimationFrame(() =>
          actionsRef.current.setWheel({ library: [colors] }, 'Add to Palettes'),
        );
        return;
      }
      const library = wheelNode.wheel?.library ?? [];
      actions.setWheel({ library: [colors, ...library] }, 'Add to Palettes');
      flash('Added to Palettes');
    },
    /** Sample an item's main colours into a new palette under it (and the
     *  library): images and GIFs as shown, a video's current frame, a 3D
     *  model rendered without its sky. */
    sampleColors: async (node: SpriteNode) => {
      const canvas = boardCanvas.current;
      if (!canvas) return;
      let source: CanvasImageSource | null = null;
      if (node.kind === 'model') {
        const aspect = node.height / Math.max(1, node.width);
        source = await canvas.modelSnapshot(node, 192, 192 * aspect);
      } else if (node.kind === 'video') {
        const video = document.querySelector<HTMLVideoElement>(`video[data-item-id="${node.id}"]`);
        source = video && video.readyState >= 2 ? video : canvas.nodeImage(node.id);
      } else {
        source = canvas.nodeImage(node.id);
      }
      if (!source && node.blobHash) {
        try {
          const response = await fetch(blobUrl(node.blobHash, 'small'));
          if (response.ok) source = await createImageBitmap(await response.blob());
        } catch {
          source = null;
        }
      }
      if (!source) {
        flash('Nothing to sample yet');
        return;
      }
      const size = 128;
      const sample = new OffscreenCanvas(size, size);
      const context2d = sample.getContext('2d', { willReadFrequently: true });
      if (!context2d) return;
      context2d.drawImage(source, 0, 0, size, size);
      const colors = extractPalette(context2d.getImageData(0, 0, size, size).data, { count: 5 });
      if (colors.length === 0) {
        flash('No colours found');
        return;
      }
      const zoom = renderedCamera.get().zoom;
      const bounds = node.rotatedBounds();
      const palette = paletteSize(colors.length, zoom);
      actions.createPalette(
        colors,
        { x: (bounds.left + bounds.right) / 2, y: bounds.bottom + palette.height / 2 + 16 / zoom },
        'Sample Colors',
      );
      if (wheelNode) {
        actions.setWheel(
          { library: [colors, ...(wheelNode.wheel?.library ?? [])] },
          'Add to Palettes',
        );
      }
    },
    /** Space: play / pause the lone selected video, audio or GIF item. */
    play_pause: () => {
      const lone = shellNodes.length === 1 ? shellNodes[0] : undefined;
      if (
        lone &&
        (lone.kind === 'video' ||
          lone.kind === 'audio' ||
          lone.kind === 'gif' ||
          lone.kind === 'youtube')
      ) {
        playMediaRef.current(lone.id);
      }
    },
    /** A line through new joints (world px): fitted, grown where a bone is
     *  long, and joined at its ends as `from` / `to` say (one step). */
    reshapeStroke: (
      id: string,
      joints: readonly { x: number; y: number }[],
      label: string,
      ends?: { from: Stroke['from']; to: Stroke['to'] },
    ) => {
      const node = boardNodesById.get(id);
      if (node?.kind !== 'stroke' || !node.stroke || joints.length < 2) return;
      const stroke = { ...node.stroke, ...(ends ?? {}) };
      const fitted = fitBox(grow(joints, stroke.bone, stroke.smooth), stroke.width);
      commitBoardOps.current(
        [
          {
            kind: 'update',
            op_id: crypto.randomUUID(),
            item_id: id,
            fields: {
              ...fitted.box,
              rotation: 0,
              metadata: {
                stroke: strokeMetadata({ ...stroke, points: fitted.points }),
                flip_x: null,
                flip_y: null,
              },
            },
          },
        ],
        label,
      );
    },
    /** A joint dragged to a new place; an end let go on a node joins it
     *  there (off any node, it lets go of the one it had). */
    moveJoint: (
      id: string,
      joints: { x: number; y: number }[],
      index: number,
      client: { x: number; y: number },
    ) => {
      const node = boardNodesById.get(id);
      if (node?.kind !== 'stroke' || !node.stroke) return;
      let { from, to } = node.stroke;
      const point = joints[index];
      if (point && (index === 0 || index === joints.length - 1)) {
        const target = boardCanvas.current?.joinableAt(client.x, client.y) ?? null;
        const anchor = anchorAt(target, point);
        if (index === 0) from = anchor;
        else to = anchor;
      }
      actions.reshapeStroke(id, joints, 'Move Joint', { from, to });
    },
    /** The draw tool on / off (bindings keys.draw_tool, the pen button). */
    draw_tool: () => {
      if (!activeBoardId) return;
      const tool = useDrawTool.getState();
      tool.setActive(!tool.active);
    },
    /** Restyle the selected lines (one undo step). */
    styleStrokes: (patch: Partial<StrokeStyle> | { from: null; to: null }, label: string) => {
      const ops: BatchRequestOp[] = shellNodes
        .filter((node) => node.kind === 'stroke')
        .map((node) => ({
          kind: 'update' as const,
          op_id: crypto.randomUUID(),
          item_id: node.id,
          fields: { metadata: { stroke: patch } },
        }));
      if (ops.length > 0) commitBoardOps.current(ops, label);
    },
    /** Show a PDF item's page `page` (a run of turns is one undo step). */
    setPage: (id: string, page: number) => {
      commitBoardOps.current(
        [
          {
            kind: 'update',
            op_id: crypto.randomUUID(),
            item_id: id,
            fields: { metadata: { pdf: { page } } },
          },
        ],
        'Turn Page',
        `pdf-page:${id}`,
      );
    },
    /** The page `delta` pages on from a PDF item's (kept within it). */
    turnPage: (id: string, delta: number) => {
      const node = boardNodesById.get(id);
      if (node?.kind !== 'pdf') return;
      const page = node.pdf?.page ?? 1;
      const next = turnPage(page, delta, pdfPages.get(node.blobHash) ?? null);
      if (next !== page) actions.setPage(id, next);
    },
    /** PageDown / PageUp: the lone selected PDF's next / previous page. */
    next_page: () => {
      const lone = shellNodes.length === 1 ? shellNodes[0] : undefined;
      if (lone?.kind === 'pdf') actions.turnPage(lone.id, 1);
    },
    previous_page: () => {
      const lone = shellNodes.length === 1 ? shellNodes[0] : undefined;
      if (lone?.kind === 'pdf') actions.turnPage(lone.id, -1);
    },
    /** Orbit mode for a model (selecting it first). */
    orbitModel: (nodeId: string) => {
      setNoteEditingId(null);
      setSelectedNodeIds([nodeId]);
      setOrbit({ id: nodeId, session: crypto.randomUUID() });
    },
    /** Merge `patch` into the selected models' view settings, one undo
     *  step (`coalesceKey` folds a whole orbit session into one). */
    setModel: (
      // A merge patch: a null deletes a key (clearing textures).
      patch: Partial<ModelSettings> | Record<string, unknown>,
      label: string,
      ids: readonly string[] = shellNodes.filter((node) => node.kind === 'model').map((n) => n.id),
      coalesceKey?: string,
    ) => {
      const ops: BatchRequestOp[] = ids.map((id) => ({
        kind: 'update' as const,
        op_id: crypto.randomUUID(),
        item_id: id,
        fields: { metadata: { model: patch } },
      }));
      if (ops.length > 0) commitBoardOps.current(ops, label, coalesceKey);
    },
    /** Pick an image for a texture channel of the selected models. */
    chooseTexture: (channel: TextureChannel) => {
      const ids = shellNodes.filter((node) => node.kind === 'model').map((node) => node.id);
      if (ids.length === 0) return;
      pendingTexture.current = { channel, ids };
      textureInput.current?.click();
    },
    setOpacity: (opacity: number, coalesceKey?: string) => {
      const changes: NodeChange[] = shellNodes.map((node) => ({
        id: node.id,
        kind: node.kind === 'note' ? 'note' : 'item',
        patch: { opacity },
      }));
      commitNodeChanges.current(changes, 'Opacity', coalesceKey);
    },
    zoomToFit: () => {
      const canvas = boardCanvas.current;
      if (!canvas) return;
      const { width, height } = canvas.size();
      const bounds = unionRect([
        ...renderedItems
          .filter(isBoardItem)
          .map((item) => boardNodesById.get(item.id)?.rotatedBounds())
          .filter((rect) => rect !== undefined),
        ...canvasNotes.map((note) => noteToNode(note).rotatedBounds()),
      ]);
      const target = fitViewport(bounds, width, height);
      if (target) {
        zoomReturn.current = null;
        canvas.flyTo(target);
      }
    },
    addNoteAt: (world: { x: number; y: number }) => addNote(world),
    /** World point for files arriving at `client` (a drop, the pointer), or
     *  the middle of the view when there is none. */
    dropPoint: (client: { x: number; y: number } | null) => {
      const host = canvasHost.current?.getBoundingClientRect();
      if (!host) return { x: 0, y: 0 };
      const at = client ?? { x: host.left + host.width / 2, y: host.top + host.height / 2 };
      return screenToWorld({ clientX: at.x, clientY: at.y }, renderedCamera.get(), host);
    },
    /** Add files (Phase 11: every type lands; the server's type handlers
     *  decide how it draws), centred where they arrived. Empty entries —
     *  dropped folders — are skipped. */
    addFiles: (files: FileList | File[], client: { x: number; y: number } | null = null) => {
      // A plugin (.vst3) isn't kept as a file: it becomes the plugin, loaded
      // from where it is installed. (Before the size check: a plugin is
      // often a folder, which arrives empty.)
      const pluginFiles = Array.from(files).filter(vst.takesFile);
      if (pluginFiles.length > 0) {
        void vst.addFiles(
          pluginFiles.map((file) => file.name),
          actionsRef.current.dropPoint(client),
        );
      }
      const accepted = Array.from(files).filter((file) => file.size > 0 && !vst.takesFile(file));
      // A PureRef board comes in whole, as a board of its own.
      const boardFiles = accepted.filter(isBoardFile);
      const rest = accepted.filter((file) => !isBoardFile(file));
      if (rest.length > 0) {
        void ingest(rest, actionsRef.current.dropPoint(client), arrivalCamera(), placeDropped);
      }
      if (boardFiles.length > 0) void actionsRef.current.importBoards(boardFiles);
    },
    /** Addresses dragged in from a web browser (a picture's, or a link's):
     *  a `data:` picture is made a file here; the server downloads the rest
     *  (`items:fetch`). What can't come in says why, in one notice. */
    addAddresses: async (
      addresses: string[],
      client: { x: number; y: number } | null,
      links: string[] = [],
    ) => {
      // A YouTube video (its link, or its thumbnail dragged from the site,
      // which is a link to it) becomes the video.
      const videos = features.youtube
        ? [...links, ...addresses].flatMap((address) => {
            const link = youtubeLink(address);
            return link ? [link] : [];
          })
        : [];
      if (videos.length > 0) {
        const unique = [...new Map(videos.map((video) => [video.id, video])).values()];
        await actionsRef.current.embedVideos(unique, { at: actionsRef.current.dropPoint(client) });
        return;
      }
      const unreachable: string[] = [];
      const files: File[] = [];
      const web: string[] = [];
      for (const address of addresses) {
        const kind = addressKind(address, window.location.origin);
        if (kind === 'web') web.push(address);
        else if (kind === 'data') {
          const file = dataUrlFile(address);
          if (file) files.push(file);
          else unreachable.push(address);
        } else if (kind === 'unreachable') unreachable.push(address);
        // 'own': something dragged within this window — nothing to bring in.
      }
      if (files.length > 0) actionsRef.current.addFiles(files, client);
      const failed =
        web.length > 0
          ? await ingestUrls(
              web,
              actionsRef.current.dropPoint(client),
              arrivalCamera(),
              placeDropped,
            )
          : [];
      const problems = [
        ...failed.map(({ url, reason }) => `${shortAddress(url)}: ${reason}`),
        ...unreachable.map(
          (url) => `${shortAddress(url)}: only this page can read it — save it, then drop the file`,
        ),
      ];
      if (problems.length > 0) {
        setNotice({
          title:
            problems.length === 1
              ? "Couldn't bring that in"
              : `Couldn't bring ${problems.length} in`,
          message: problems.join('; '),
        });
      }
    },
    /**
     * YouTube videos onto the board: each looked up (its title, its
     * thumbnail kept as its picture — without them, offline, it's still
     * made), then made in one undo step. `at`: centred on a world point
     * (a drop). `note`: under the note — or in its place (`replace`, a
     * note that was only the link: one step turns it into the video).
     */
    embedVideos: async (
      links: YoutubeLink[],
      where: { at: { x: number; y: number } } | { note: Note; replace?: boolean },
    ) => {
      const boardId = activeBoardId;
      if (!boardId || links.length === 0) return;
      const found = await Promise.all(
        links.map((link) => resolveYoutube(link.id).catch(() => null)),
      );
      const board = useBoardStore.getState();
      const current = board.snapshot;
      if (!current || board.activeBoardId !== boardId) return;
      addBlobs(found.flatMap((video) => (video?.thumb ? [video.thumb] : [])));
      const zoom = arrivalCamera().zoom || 1;
      const gap = 16 / zoom;
      const note = 'note' in where ? where.note : null;
      const width = note ? Math.max(note.width, 240) : 480 / zoom;
      let z = topZ(current) + 1;
      let offset = 0;
      const items = links.map((link, index) => {
        const box = videoBox(width, link.short);
        const corner = note
          ? 'replace' in where && where.replace
            ? { x: note.x, y: note.y }
            : { x: note.x + offset, y: note.y + note.height + gap }
          : {
              x: (where as { at: { x: number; y: number } }).at.x - box.width / 2 + offset,
              y: (where as { at: { x: number; y: number } }).at.y - box.height / 2,
            };
        offset += box.width + gap;
        const video = found[index];
        return youtubeItem({
          id: crypto.randomUUID(),
          boardId,
          clip: { id: link.id, start: link.start, end: null, title: video?.title ?? null },
          thumb: video?.thumb?.hash ?? null,
          ...corner,
          ...box,
          zIndex: z++,
        });
      });
      const ops: BatchRequestOp[] = [
        ...(note && 'replace' in where && where.replace
          ? [{ kind: 'delete_notes' as const, op_id: crypto.randomUUID(), note_ids: [note.id] }]
          : []),
        ...items.map((item) => ({
          kind: 'restore_item' as const,
          op_id: crypto.randomUUID(),
          item,
          tag_ids: [],
        })),
      ];
      commitBoardOps.current(ops, items.length === 1 ? 'Embed Video' : 'Embed Videos');
      setNoteEditingId(null);
      setSelectedNodeIds(items.map((item) => item.id));
    },
    /** A YouTube item's clip (in / out points; null = the video's own). */
    setClip: (id: string, clip: { start: number | null; end: number | null }, label: string) => {
      actions.setItemMeta(id, { youtube: clip }, label);
    },
    /** Import board files one after another; the last one stays open. */
    importBoards: async (files: File[]) => {
      for (const file of files) {
        const result = await importBoard(file);
        // A board's own file dropped back in just opens that board.
        if (!result || result.reopened) continue;
        const counts = [
          `${result.images} ${result.images === 1 ? 'image' : 'images'}`,
          `${result.notes} ${result.notes === 1 ? 'note' : 'notes'}`,
        ].join(', ');
        setNotice({
          title: `Imported ${result.name}`,
          message:
            result.skipped.length > 0
              ? `${counts}. Not brought in: ${result.skipped.join('; ')}.`
              : `${counts}.`,
        });
      }
    },
    add_files: () => {
      if (activeBoardId) fileInput.current?.click();
    },
    /** Ctrl+F: the search panel, at the cursor (else the top of the view). */
    find: () => {
      if (!snapshot) return;
      setSearchAt(lastPointer.current ?? { x: window.innerWidth / 2 - 180, y: 64 });
    },
    /** Ctrl+C / Ctrl+X: capture the selection (and its group-mates). */
    copy: (cut: boolean) => {
      if (!snapshot || shellNodes.length === 0) return false;
      clipboardRef.current = {
        clip: copySelection(
          snapshot,
          shellNodes.map((node) => node.id),
        ),
        marker: `refthing-clipboard:${crypto.randomUUID()}`,
      };
      if (cut) deleteSelectionRef.current();
      return true;
    },
    /** Paste our clipboard centred on `at` (world), else on the cursor, else
     *  on the middle of the view. One undo entry; the paste is selected. */
    pasteClipboard: (at: { x: number; y: number } | null) => {
      const held = clipboardRef.current;
      if (!snapshot || !held) return;
      const camera = renderedCamera.get();
      const host = canvasHost.current?.getBoundingClientRect();
      const pointer = lastPointer.current;
      const target =
        at ??
        (pointer && host
          ? screenToWorld({ clientX: pointer.x, clientY: pointer.y }, camera, host)
          : host
            ? screenToWorld(
                { clientX: host.left + host.width / 2, clientY: host.top + host.height / 2 },
                camera,
                host,
              )
            : { x: 0, y: 0 });
      const { ops, ids } = pasteOps(snapshot, held.clip, target);
      commitBoardOps.current(ops, 'Paste');
      setNoteEditingId(null);
      setSelectedNodeIds(ids);
    },
    pasteImages: async (at: { x: number; y: number } | null = null) => {
      try {
        const files: File[] = [];
        for (const entry of await navigator.clipboard.read()) {
          if (entry.types.includes('text/plain') && clipboardRef.current) {
            const text = await (await entry.getType('text/plain')).text();
            if (text === clipboardRef.current.marker) {
              actionsRef.current.pasteClipboard(at);
              return;
            }
          }
          const type = entry.types.find((candidate) => candidate.startsWith('image/'));
          if (!type) continue;
          const blob = await entry.getType(type);
          files.push(new File([blob], `pasted.${type.split('/')[1] ?? 'png'}`, { type }));
        }
        if (files.length > 0)
          void ingest(files, actionsRef.current.dropPoint(null), arrivalCamera(), placeDropped);
      } catch {
        // Clipboard permission denied or empty — Ctrl+V still works.
      }
    },
  };
  const actionsRef = useRef(actions);
  /** Which palette swatch a client point is on, if any. */
  const swatchUnder = (clientX: number, clientY: number) => {
    const canvas = boardCanvas.current;
    const nodeId = canvas?.nodeIdAt(clientX, clientY);
    const node = nodeId ? boardNodesById.get(nodeId) : undefined;
    if (node?.kind !== 'palette') return null;
    const colors = node.colors ?? [];
    const world = screenToWorld(
      { clientX, clientY },
      renderedCamera.get(),
      canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
    );
    const index = swatchAt(node, colors.length, world);
    const hex = index === null ? undefined : colors[index];
    return hex ? { node, hex } : null;
  };
  // A click on a swatch copies its hex and samples it into the wheel.
  paletteClickRef.current = (nodeId, clientX, clientY) => {
    if (boardNodesById.get(nodeId)?.kind !== 'palette') return;
    const hit = swatchUnder(clientX, clientY);
    if (!hit) return;
    actionsRef.current.copyHex(hit.hex);
    const wheel = wheelNode?.wheel;
    if (wheelNode && wheel) {
      const points = harmonize(hexToHsv(hit.hex), wheel.harmony);
      actionsRef.current.setWheel(
        { base: hit.hex, colors: points.map(hsvToHex), points },
        'Sample Color',
        wheelNode.id,
      );
    }
  };
  // Presses taken before the canvas or the selection shell reads them: a
  // plugin port pulls a cable (bindings `connect`), and Alt+drag (bindings
  // `pull_color`) on a swatch pulls a copy of it out.
  swatchPressRef.current = (event) => {
    if (vst.portPress(event)) return true;
    const action = resolvePress(event.button, heldModifiers(event, isHeld), 'swatch');
    if (action !== 'pull_color') return false;
    const hit = swatchUnder(event.clientX, event.clientY);
    if (!hit) return false;
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY };
    let moved = false;
    const move = (moveEvent: PointerEvent) => {
      if (!moved && Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 4)
        return;
      moved = true;
      setPullGhost({ hex: hit.hex, x: moveEvent.clientX, y: moveEvent.clientY });
    };
    const up = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setPullGhost(null);
      if (!moved) return;
      const world = screenToWorld(
        { clientX: upEvent.clientX, clientY: upEvent.clientY },
        renderedCamera.get(),
        canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
      );
      actionsRef.current.createPalette([hit.hex], world, 'Pull Color');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return true;
  };
  actionsRef.current = actions;

  // §4 double-click: a note enters Editing; an image zooms in on itself (again
  // to return); empty canvas zooms to fit everything (plan: MOUSE table).
  const doubleClickRef = useRef<(nodeId: string | null) => void>(() => undefined);
  doubleClickRef.current = (nodeId) => {
    const canvas = boardCanvas.current;
    if (!canvas) return;
    const node = nodeId ? boardNodesById.get(nodeId) : undefined;
    // What is under the pointer picks the action from the bindings table.
    const target =
      !nodeId || !node
        ? 'empty'
        : noteIds.has(nodeId)
          ? 'note'
          : node.groupId && node.groupId !== drillGroupId
            ? 'group'
            : node.kind === 'video' || node.kind === 'audio'
              ? 'media'
              : node.kind === 'gif' || node.kind === 'youtube' || node.kind === 'pdf'
                ? node.kind
                : node.kind === 'model'
                  ? 'model'
                  : node.kind === 'vst'
                    ? 'vst'
                    : node.kind === 'file'
                      ? 'file'
                      : 'item';
    const action = bindings().doubleClick[target];
    if (action === 'zoom_to_fit') {
      actions.zoomToFit();
      return;
    }
    if (!nodeId || !node) return;
    if (action === 'enter_note_edit' && target === 'note') {
      setSelectedNodeIds([nodeId]);
      setNoteEditingId(nodeId);
      return;
    }
    // §6 RULE 2: drill in and select the child under the cursor (locked or
    // not — drilling never alters the group).
    if (action === 'drill_into_group' && node.groupId) {
      setDrillGroupId(node.groupId);
      setSelectedNodeIds([nodeId]);
      return;
    }
    if (
      action === 'play_media' &&
      (node.kind === 'video' ||
        node.kind === 'audio' ||
        node.kind === 'gif' ||
        node.kind === 'youtube')
    ) {
      playMediaRef.current(nodeId);
      return;
    }
    if (action === 'orbit_model' && node.kind === 'model') {
      actions.orbitModel(nodeId);
      return;
    }
    if (action === 'open_plugin' && node.kind === 'vst') {
      vst.open(nodeId);
      return;
    }
    if (action === 'open_file' && node.kind !== 'note') {
      // (A plugin shown as a plain card — its feature off — has no file.)
      if (node.blobHash) actions.openFile(node);
      return;
    }
    if (action !== 'zoom_to_item') return;
    if (zoomReturn.current?.nodeId === nodeId) {
      canvas.flyTo(zoomReturn.current.viewport);
      zoomReturn.current = null;
      return;
    }
    const { width, height } = canvas.size();
    const camera = fitViewport(node.rotatedBounds(), width, height, 24);
    if (!camera) return;
    zoomReturn.current = { nodeId, viewport: canvas.getViewport() };
    canvas.flyTo(camera);
  };

  // Orbit mode belongs to one selected model: any other selection ends it.
  useEffect(() => {
    if (orbit && !(selectedNodeIds.length === 1 && selectedNodeIds[0] === orbit.id)) {
      setOrbit(null);
    }
  }, [orbit, selectedNodeIds]);
  // Crop mode belongs to one selected image: any other selection ends it.
  useEffect(() => {
    if (cropNodeId && !(selectedNodeIds.length === 1 && selectedNodeIds[0] === cropNodeId)) {
      setCropNodeId(null);
    }
  }, [cropNodeId, selectedNodeIds]);
  useEffect(() => {
    if (!cropNodeId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter') setCropNodeId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cropNodeId]);

  // Board keyboard map (canvas/controls.ts). Typing targets keep their keys.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], dialog, [role="dialog"], [role="menu"]',
        )
      )
        return;
      const action = resolveKey(event);
      if (!action) return;
      // Space on a focused control is that control's (the player's own Play
      // button toggles by itself); held down, it doesn't flicker playback.
      if (action === 'play_pause' && (event.repeat || target?.closest('button, [role="slider"]')))
        return;
      event.preventDefault();
      const run = actionsRef.current;
      switch (action) {
        case 'nudge_left':
          return run.nudge(-1, 0, event.shiftKey);
        case 'nudge_right':
          return run.nudge(1, 0, event.shiftKey);
        case 'nudge_up':
          return run.nudge(0, -1, event.shiftKey);
        case 'nudge_down':
          return run.nudge(0, 1, event.shiftKey);
        case 'select_all':
          return run.selectAll();
        default:
          return run[action]();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Dev-only test hook for the browser gesture suite (frontend/e2e). Exposes
  // the live model next to what Pixi actually painted, so tests assert the
  // DOM chrome against the real render. Stripped from production builds.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __refthing?: unknown }).__refthing = {
      boardId: activeBoardId,
      selection: selectedNodeIds,
      editing: noteEditingId,
      drillGroupId,
      cropNodeId,
      get viewport() {
        return renderedCamera.get();
      },
      targetViewport: viewport,
      // A getter: building 20k plain objects on every render was a real cost
      // on big boards even in dev; tests read it on demand.
      get nodes() {
        return boardNodes.map((node) => ({
          crop: node.crop,
          id: node.id,
          kind: node.kind,
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          rotation: node.rotation,
          zIndex: node.zIndex,
          poster: node.kind === 'note' ? undefined : node.poster,
          style: node.kind === 'note' ? node.style : undefined,
          colors: node.kind === 'palette' ? node.colors : undefined,
          wheel: node.kind === 'colorwheel' ? node.wheel : undefined,
          vst: node.kind === 'vst' ? node.vst : undefined,
          youtube: node.kind === 'youtube' ? node.youtube : undefined,
          pdf: node.kind === 'pdf' ? node.pdf : undefined,
          stroke: node.kind === 'stroke' ? node.stroke : undefined,
          blobHash: node.kind === 'note' ? undefined : node.blobHash || undefined,
        }));
      },
      /** What the plugin host last said (host state, each plugin's status). */
      get vst() {
        const { host, nodes, available, syncing, live } = useVstStore.getState();
        return { host, nodes, available, syncing, live };
      },
      notes: snapshot?.notes.map((note) => ({ id: note.id, text: noteText(note.content_json) })),
      get groups() {
        return snapshot?.groups.map((group) => ({
          id: group.id,
          locked: group.locked,
          members: snapshot.items.filter((item) => item.group_id === group.id).map((i) => i.id),
        }));
      },
      tags: snapshot?.tags.map((tag) => ({ id: tag.id, name: tag.name })),
      itemTags: snapshot?.item_tags,
      undoDepth: undoStack.current.length,
      painted: (id: string) => boardCanvas.current?.paintedClientRect(id) ?? null,
      /** A PDF item's state: card / page N / error: … */
      pdf: (id: string) => {
        const node = boardNodesById.get(id);
        return node && node.kind === 'pdf'
          ? (boardCanvas.current?.pdfStatus(id, node.blobHash) ?? null)
          : null;
      },
      /** A 3D model item's state: card / cached / rendered / error: … */
      model: (id: string) => boardCanvas.current?.modelStatus(id) ?? null,
      /** A model item's view settings as the node carries them. */
      modelSettings: (id: string) => {
        const node = boardNodesById.get(id);
        return node && node.kind === 'model' ? node.model : null;
      },
      orbiting: orbit?.id ?? null,
      /** A note's laid-out text height (world px, padding included). */
      noteTextHeight: (id: string) => {
        const note = snapshot?.notes.find((candidate) => candidate.id === id);
        return note ? noteTextHeight(note) : null;
      },
    };
  });

  // Undo history is per-board: switching boards drops both stacks. The dep
  // is the point — the body only touches refs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: fire on board switch
  useEffect(() => {
    undoStack.current = [];
    redoStack.current = [];
    setDrillGroupId(null);
    setResidentMedia([]);
  }, [activeBoardId]);

  /** Drawn lines' menu entries: their look, and their joined ends. */
  const strokeMenu = (strokes: SpriteNode[]): MenuEntry[] => {
    const first = strokes[0]?.stroke;
    if (!first) return [];
    const all = (test: (stroke: Stroke) => boolean) =>
      strokes.every((node) => !!node.stroke && test(node.stroke));
    const style = (patch: Partial<StrokeStyle>, label: string) => () =>
      actions.styleStrokes(patch, label);
    const ends = all((stroke) => stroke.start === 'arrow' && stroke.end === 'arrow')
      ? 'both'
      : all((stroke) => stroke.end === 'arrow' && stroke.start === 'none')
        ? 'end'
        : all((stroke) => stroke.end === 'none' && stroke.start === 'none')
          ? 'none'
          : null;
    const wheelColor = wheelNode?.wheel?.base ?? null;
    const colors = [
      ...STROKE_COLORS,
      ...(wheelColor && !STROKE_COLORS.includes(wheelColor) ? [wheelColor] : []),
    ];
    return [
      { separator: true, label: strokes.length > 1 ? 'Lines' : 'Line', heading: true },
      {
        label: 'Ends',
        action: () => undefined,
        keepOpen: true,
        choices: [
          {
            label: 'Line',
            active: ends === 'none',
            action: style({ start: 'none', end: 'none' }, 'Line Ends'),
          },
          {
            label: 'Arrow',
            active: ends === 'end',
            action: style({ start: 'none', end: 'arrow' }, 'Line Ends'),
          },
          {
            label: 'Both',
            active: ends === 'both',
            action: style({ start: 'arrow', end: 'arrow' }, 'Line Ends'),
          },
        ],
      },
      {
        label: 'Dash',
        action: () => undefined,
        keepOpen: true,
        choices: (['solid', 'dashed', 'dotted'] as const).map((dash) => ({
          label: dash === 'solid' ? 'Solid' : dash === 'dashed' ? 'Dashed' : 'Dotted',
          active: all((stroke) => stroke.dash === dash),
          action: style({ dash }, 'Line Dash'),
        })),
      },
      {
        label: 'Width',
        action: () => undefined,
        keepOpen: true,
        choices: (Object.entries(STROKE_WIDTHS) as [string, number][]).map(([name, width]) => ({
          label: name[0]?.toUpperCase() + name.slice(1),
          active: all((stroke) => stroke.width === width),
          action: style({ width }, 'Line Width'),
        })),
      },
      {
        label: 'Color',
        action: () => undefined,
        keepOpen: true,
        choices: [
          {
            label: 'Ink',
            swatch: 'auto',
            active: all((stroke) => stroke.color === null),
            action: style({ color: null }, 'Line Color'),
          },
          ...colors.map((color) => ({
            label: color === wheelColor ? `Wheel color ${color}` : color,
            swatch: color,
            active: all((stroke) => stroke.color === color),
            action: style({ color }, 'Line Color'),
          })),
        ],
      },
      {
        label: 'Smooth',
        checked: all((stroke) => stroke.smooth),
        action: () => actions.styleStrokes({ smooth: !first.smooth }, 'Smooth Line'),
      },
      {
        label: 'Detach Ends',
        disabled: !strokes.some((node) => node.stroke?.from || node.stroke?.to),
        action: () => actions.styleStrokes({ from: null, to: null }, 'Detach Line'),
      },
    ];
  };

  /** A PDF item's menu entries: its pages (the page bar's, in words). */
  const pdfMenu = (node: SpriteNode): MenuEntry[] => {
    const pages = pdfPages.get(node.blobHash) ?? null;
    const page = node.pdf?.page ?? 1;
    return [
      {
        label: 'Next Page',
        disabled: !pages || page >= pages,
        action: () => actions.turnPage(node.id, 1),
      },
      {
        label: 'Previous Page',
        disabled: page <= 1,
        action: () => actions.turnPage(node.id, -1),
      },
      {
        label: 'Go to Page…',
        disabled: !pages,
        action: () => setAskPage((count) => count + 1),
      },
    ];
  };

  /** A YouTube item's menu entries: play, its clip's in and out points
   *  (set where the playing video is), and its page. */
  const youtubeMenu = (id: string, clip: YoutubeClip): MenuEntry[] => {
    const live = liveYoutube?.node.id === id;
    const now = live ? (youtubeHandle.current?.time() ?? null) : null;
    return [
      { label: live ? 'Play / Pause' : 'Play', action: () => playMediaRef.current(id) },
      ...(live
        ? [
            {
              label: 'Set In Point Here',
              disabled: now === null,
              action: () => {
                if (now !== null) actions.setClip(id, setPoint(clip, 'start', now), 'Set In Point');
              },
            },
            {
              label: 'Set Out Point Here',
              disabled: now === null,
              action: () => {
                if (now !== null) actions.setClip(id, setPoint(clip, 'end', now), 'Set Out Point');
              },
            },
          ]
        : [{ label: 'Set In and Out…', action: () => playMediaRef.current(id) }]),
      ...(clip.start !== null || clip.end !== null
        ? [
            {
              label: 'Clear In and Out',
              action: () => actions.setClip(id, { start: null, end: null }, 'Clear In and Out'),
            },
          ]
        : []),
      { label: 'Open on YouTube', action: () => void openWebPage(watchUrl(clip)) },
    ];
  };

  const toasts: Toast[] = [];
  if (health.kind === 'error' && !healthDismissed) {
    toasts.push({
      id: 'health',
      kind: 'error',
      title: 'Can’t reach the RefThing server',
      message: `Boards can’t open or save until it answers (${health.message}).`,
      action: { label: 'Try again', run: () => connectRef.current() },
      onDismiss: () => setHealthDismissed(true),
    });
  }
  if (error) {
    toasts.push({ id: 'error', kind: 'error', title: error, onDismiss: clearError });
  }
  if (bindingsError && !bindingsDismissed) {
    toasts.push({
      id: 'bindings',
      kind: 'error',
      title: 'bindings.toml was ignored',
      message: `The default controls are in use. ${bindingsError}`,
      onDismiss: () => setBindingsDismissed(true),
    });
  }
  if (update.status === 'available' && !update.dismissed) {
    toasts.push({
      id: 'update',
      kind: 'info',
      title: `RefThing ${update.available} is available`,
      message: 'Install it now — your boards are saved, and RefThing reopens when it’s done.',
      action: { label: 'Install and restart', run: () => void update.install() },
      onDismiss: update.dismiss,
    });
  } else if (
    (update.status === 'downloading' || update.status === 'installing') &&
    !update.dismissed
  ) {
    toasts.push({
      id: 'update',
      kind: 'info',
      title:
        update.status === 'installing'
          ? 'Installing the update…'
          : `Downloading RefThing ${update.available}${
              update.progress === null ? '…' : ` — ${Math.round(update.progress * 100)}%`
            }`,
      onDismiss: update.dismiss,
    });
  } else if (update.status === 'error' && update.available && !update.dismissed) {
    toasts.push({
      id: 'update',
      kind: 'error',
      title: 'The update didn’t install',
      message: update.error ?? undefined,
      action: { label: 'Try again', run: () => void update.check() },
      onDismiss: update.dismiss,
    });
  }
  if (notice) {
    toasts.push({
      id: `notice:${notice.title}`,
      kind: 'info',
      title: notice.title,
      message: notice.message,
      onDismiss: () => setNotice(null),
    });
  }

  // Empty and settled: not while it loads or while files are arriving.
  const boardIsEmpty =
    !!snapshot && snapshot.items.length === 0 && snapshot.notes.length === 0 && !loading && !busy;
  const noBoards = health.kind === 'ok' && !loading && !activeBoardId && boards.length === 0;
  const status = busy ?? (loading && activeBoardId ? 'Opening board…' : null);
  const primaryKey = /Mac|iP(hone|ad)/.test(navigator.platform) ? '⌘' : 'Ctrl+';

  /** Files dropped or chosen: onto the open board at `client`, or — with no
   *  board yet — onto a new one. */
  const dropFiles = async (files: FileList | File[], client: { x: number; y: number } | null) => {
    if (activeBoardId) {
      actions.addFiles(files, client);
      return;
    }
    const all = Array.from(files).filter((file) => file.size > 0 && !vst.takesFile(file));
    const pluginFiles = Array.from(files).filter(vst.takesFile);
    // Board files need no board to land on: each becomes its own.
    const boardFiles = all.filter(isBoardFile);
    if (boardFiles.length > 0) await actions.importBoards(boardFiles);
    const accepted = all.filter((file) => !isBoardFile(file));
    if (accepted.length === 0 && pluginFiles.length === 0) return;
    await createAndOpenBoard('Untitled board');
    // A new board opens framed on the world origin.
    if (accepted.length > 0) {
      await ingest(accepted, { x: 0, y: 0 }, { ...arrivalCamera(), zoom: 1 }, placeDropped);
    }
    if (pluginFiles.length > 0) {
      await vst.addFiles(
        pluginFiles.map((file) => file.name),
        { x: 0, y: 0 },
      );
    }
  };

  /** Addresses dragged in from a browser: onto the open board at `client`,
   *  or — with no board yet — onto a new one. */
  const dropAddresses = async (
    addresses: string[],
    client: { x: number; y: number } | null,
    links: string[] = [],
  ) => {
    if (addresses.length === 0 && links.length === 0) return;
    if (!activeBoardId) {
      await createAndOpenBoard('Untitled board');
      await actionsRef.current.addAddresses(addresses, null, links);
      return;
    }
    await actions.addAddresses(addresses, client, links);
  };

  // With no board yet (first run) the board group stays out: it's the way in.
  const boardCornerShown = useProximityReveal(boardCorner, !activeBoardId);
  const windowCornerShown = useProximityReveal(windowCorner, false);

  // Text controls for the notes in the selection (§5B: a note's rare
  // actions live in its menu). Rows stay open while you adjust.
  // The menu shows every font in its own letters; a slider let go of by
  // closing the menu (Escape) changes nothing.
  const menuOpen = menu !== null;
  useEffect(() => {
    if (menuOpen) void ensureFonts(addedFonts);
    else setNotePreview(null);
  }, [menuOpen, addedFonts]);
  const shownNotes = renderedNotes.filter((note) => selectedNodeIds.includes(note.id));
  const shownStyle = noteStyle(shownNotes[0]?.content_json);
  /** A slider over one text setting: the notes show it as it moves; letting
   *  go saves it (steps close together are one undo). */
  const styleSlider = (
    label: string,
    range: { value: number; min: number; max: number; step: number; text: string },
    patch: (value: number) => Partial<NoteStyle>,
    disabled = false,
  ): MenuEntry => {
    const ids = selectedNoteRecords.map((note) => note.id);
    return {
      label,
      action: () => undefined,
      slider: {
        ...range,
        disabled,
        onSlide: (value) => setNotePreview({ ids, style: patch(value) }),
        onSettle: (value) => {
          setNotePreview(null);
          actions.styleNotes(patch(value), ids, `text:${label}:${ids.join()}`);
        },
      },
    };
  };
  const weightSlider = (): MenuEntry => {
    const weights = weightsOf(shownStyle.font);
    if ('from' in weights) {
      const value = Math.min(weights.to, Math.max(weights.from, shownStyle.weight));
      return styleSlider(
        'Weight',
        { value, min: weights.from, max: weights.to, step: 1, text: String(value) },
        (weight) => ({ weight }),
      );
    }
    // Only these weights exist in the font: the slider moves between them.
    const { steps } = weights;
    const value = nearestStep(steps, shownStyle.weight);
    return styleSlider(
      'Weight',
      { value, min: 0, max: Math.max(1, steps.length - 1), step: 1, text: String(steps[value]) },
      (index) => ({ weight: steps[index] ?? DEFAULT_NOTE_STYLE.weight }),
      steps.length < 2,
    );
  };
  const every = <K extends keyof NoteStyle>(key: K, value: NoteStyle[K]) =>
    selectedNoteStyles.length > 0 && selectedNoteStyles.every((style) => style[key] === value);
  const fills = selectedNoteRecords.map((note) => note.bg_color);
  // 3D models in the selection: how they're shown (never the model itself).
  const selectedModels = shellNodes.filter((node): node is SpriteNode => node.kind === 'model');
  const modelsAll = (test: (settings: ModelSettings) => boolean) =>
    selectedModels.length > 0 &&
    selectedModels.every((node) => test(node.model ?? DEFAULT_MODEL_SETTINGS));
  const modelMenu: MenuEntry[] =
    selectedModels.length === 0
      ? []
      : [
          {
            label: 'Shade',
            keepOpen: true,
            action: () => undefined,
            choices: (
              [
                ['Original', 'original'],
                ['Smooth', 'smooth'],
                ['Flat', 'flat'],
              ] as const
            ).map(([label, shading]) => ({
              label,
              active: modelsAll((settings) => settings.shading === shading),
              action: () => actions.setModel({ shading }, `Shade ${label}`),
            })),
          },
          {
            label: 'Textures',
            action: () => undefined,
            submenu: [
              ...(
                [
                  ['Color…', 'color'],
                  ...(selectedModels.some((node) => node.model?.packedMro)
                    ? ([['MRO…', 'mro']] as const)
                    : ([
                        ['Metalness…', 'metalness'],
                        ['Roughness…', 'roughness'],
                      ] as const)),
                  ['Normal…', 'normal'],
                  ...(selectedModels.some((node) => node.model?.packedMro)
                    ? []
                    : ([['AO…', 'ao']] as const)),
                ] as const
              ).map(([label, channel]) => ({
                label,
                // A check: this map is set (choosing again replaces it).
                checked: modelsAll((settings) => settings.textures[channel] !== undefined),
                action: () => actions.chooseTexture(channel),
              })),
              { separator: true as const, label: 'texture-options' },
              {
                label: 'Invert Roughness',
                checked: modelsAll((settings) => settings.roughnessInvert),
                keepOpen: true,
                action: () =>
                  actions.setModel(
                    { roughnessInvert: !modelsAll((settings) => settings.roughnessInvert) },
                    'Invert Roughness',
                  ),
              },
              {
                label: 'Packed MRO',
                checked: modelsAll((settings) => settings.packedMro),
                keepOpen: true,
                action: () =>
                  actions.setModel(
                    { packedMro: !modelsAll((settings) => settings.packedMro) },
                    'Packed MRO',
                  ),
              },
              { separator: true as const, label: 'texture-clear' },
              {
                label: 'Clear Textures',
                disabled: !selectedModels.some(
                  (node) => Object.keys(node.model?.textures ?? {}).length > 0,
                ),
                action: () => actions.setModel({ textures: null }, 'Clear Textures'),
              },
            ],
          },
          {
            label: 'Projection',
            keepOpen: true,
            action: () => undefined,
            choices: (
              [
                ['Persp', 'perspective'],
                ['Ortho', 'orthographic'],
              ] as const
            ).map(([label, projection]) => ({
              label,
              active: modelsAll((settings) => settings.projection === projection),
              // Chosen here, it stays (an axis view's ortho doesn't).
              action: () =>
                actions.setModel({ projection, axisView: false }, `${label} Projection`),
            })),
          },
          {
            label: 'Background',
            checked: modelsAll((settings) => settings.background),
            keepOpen: true,
            action: () =>
              actions.setModel(
                { background: !modelsAll((settings) => settings.background) },
                'Background',
              ),
          },
          ...(selectedModels.length === 1 && selectedModels[0]
            ? [
                orbit?.id === selectedModels[0].id
                  ? { label: 'Done Orbiting', shortcut: 'Esc', action: () => setOrbit(null) }
                  : {
                      label: 'Orbit',
                      shortcut: 'Double-click',
                      action: () => actions.orbitModel(selectedModels[0]?.id ?? ''),
                    },
              ]
            : []),
          {
            label: 'Reset View',
            disabled: modelsAll(isDefaultView),
            action: () => actions.setModel(viewOf(DEFAULT_MODEL_SETTINGS), 'Reset View'),
          },
        ];
  const notesOnly = selectedNoteRecords.length === selectedNodeIds.length;
  const opacitySlider: MenuEntry = {
    label: 'Opacity',
    action: () => undefined,
    slider: {
      value: Math.round((shownNotes[0]?.opacity ?? 1) * 100),
      min: 5,
      max: 100,
      step: 1,
      text: `${Math.round((shownNotes[0]?.opacity ?? 1) * 100)}%`,
      onSlide: (value) =>
        setNotePreview({ ids: selectedNoteRecords.map((note) => note.id), opacity: value / 100 }),
      onSettle: (value) => {
        setNotePreview(null);
        actions.setOpacity(value / 100, `opacity:${selectedNodeIds.join()}`);
      },
    },
  };
  const textMenu: MenuEntry[] =
    selectedNoteRecords.length === 0
      ? []
      : [
          { separator: true, heading: true, label: 'Text' },
          {
            label: 'Font',
            detail: selectedNoteStyles.every((style) => sameFont(style.font, shownStyle.font))
              ? fontLabel(shownStyle.font)
              : 'Mixed',
            font: fontFamily(shownStyle.font),
            action: () => undefined,
            submenu: [
              ...[
                ...(Object.keys(NOTE_FONTS) as NoteFontId[]),
                ...addedFonts,
                ...boardFonts.filter((font) => !addedFonts.some((added) => sameFont(added, font))),
              ].map((font) => ({
                label: fontLabel(font),
                font: fontFamily(font),
                checked: selectedNoteStyles.every((style) => sameFont(style.font, font)),
                keepOpen: true,
                action: () => actions.styleNotes({ font }),
                ...(typeof font !== 'string' && addedFonts.includes(font)
                  ? {
                      remove: {
                        label: `Remove ${font.family} from the list`,
                        action: () => useFonts.getState().remove(font.family),
                      },
                    }
                  : {}),
              })),
              { separator: true as const, label: 'fonts' },
              { label: 'Add Font…', action: actions.chooseFont },
            ],
          },
          {
            label: 'Style',
            keepOpen: true,
            action: () => undefined,
            choices: [
              {
                label: 'Bold',
                icon: 'bold',
                toggle: true,
                active: selectedNoteStyles.every(isBold),
                action: actions.bold,
              },
              {
                label: 'Italic',
                icon: 'italic',
                toggle: true,
                active: every('italic', true),
                action: actions.italic,
              },
              ...(
                [
                  ['Left', 'left', 'alignLeft'],
                  ['Center', 'center', 'alignCenter'],
                  ['Right', 'right', 'alignRight'],
                ] as const
              ).map(([label, align, icon]) => ({
                label,
                icon,
                apart: align === 'left',
                active: every('align', align),
                action: () => actions.styleNotes({ align }),
              })),
            ],
          },
          styleSlider(
            'Size',
            {
              // Even steps along the track are even ratios of size.
              value: sizeToTrack(shownStyle.size),
              min: 0,
              max: SIZE_TRACK,
              step: 1,
              text: String(Math.round(shownStyle.size)),
            },
            (at) => ({ size: trackToSize(at) }),
          ),
          weightSlider(),
          styleSlider(
            'Slant',
            {
              value: shownStyle.slant,
              min: NOTE_LIMITS.slant[0],
              max: NOTE_LIMITS.slant[1],
              step: 1,
              text: `${Math.round(shownStyle.slant)}°`,
            },
            // A lean of its own takes over from the font's italic.
            (slant) => ({ slant, italic: false }),
          ),
          styleSlider(
            'Line spacing',
            {
              value: shownStyle.leading,
              min: NOTE_LIMITS.leading[0],
              max: NOTE_LIMITS.leading[1],
              step: 0.05,
              text: `${shownStyle.leading.toFixed(2)}×`,
            },
            (leading) => ({ leading }),
          ),
          styleSlider(
            'Letter spacing',
            {
              value: shownStyle.spacing,
              min: NOTE_LIMITS.spacing[0],
              max: NOTE_LIMITS.spacing[1],
              step: 0.01,
              text: `${Math.round(shownStyle.spacing * 100)}%`,
            },
            (spacing) => ({ spacing }),
          ),
          {
            label: 'Markdown',
            keepOpen: true,
            checked: every('markdown', true),
            action: () => actions.styleNotes({ markdown: !every('markdown', true) }),
          },
          { separator: true, heading: true, label: 'Color' },
          {
            label: 'Text',
            keepOpen: true,
            action: () => undefined,
            choices: [
              {
                label: 'Automatic',
                swatch: 'auto',
                active: every('color', null),
                action: () => actions.styleNotes({ color: null }),
              },
              ...NOTE_TEXT_COLORS.map(({ name, value }) => ({
                label: name,
                swatch: value,
                active: every('color', value),
                action: () => actions.styleNotes({ color: value }),
              })),
            ],
          },
          {
            label: 'Fill',
            keepOpen: true,
            action: () => undefined,
            choices: [
              {
                label: 'No fill',
                swatch: null,
                active: fills.every((fill) => fill === null),
                action: () => actions.fillNotes(null),
              },
              ...NOTE_FILLS.map(({ name, value }) => ({
                label: name,
                swatch: value,
                active: fills.every((fill) => fill === value),
                action: () => actions.fillNotes(value),
              })),
            ],
          },
          // With anything else selected too, opacity is the whole selection's
          // (its row further down).
          ...(notesOnly ? [opacitySlider] : []),
          { separator: true, label: 'text' },
        ];

  // More Formats: the kinds of thing a board can hold beyond files dropped
  // on it — each found where it is installed on this computer, not picked
  // as a file. One entry per format, with that format's own menu under it.
  // (Built only while the canvas menu is up: a list can be long.)
  const moreFormats: MenuEntry[] = menu?.kind === 'canvas' ? vst.formatEntries(menu.world) : [];
  const canvasMenu: MenuEntry[] = [
    { label: 'Add Note', action: () => actions.addNoteAt(menu?.world ?? { x: 0, y: 0 }) },
    {
      label: 'Paste',
      shortcut: `${primaryKey}V`,
      action: () => void actions.pasteImages(menu?.world ?? null),
    },
    { label: 'Add Files…', shortcut: `${primaryKey}O`, action: actions.add_files },
    ...(moreFormats.length > 0
      ? [{ label: 'More Formats', action: () => undefined, submenu: moreFormats }]
      : []),
    { separator: true, label: 'view' },
    {
      label: 'Search…',
      shortcut: `${primaryKey}F`,
      action: () => setSearchAt(menu?.client ?? null),
    },
    { label: 'Zoom to Fit', action: actions.zoomToFit },
  ];

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: file drops land anywhere in the window
    <div
      className="app-shell"
      onDragEnter={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        setFileDrag((count) => count + 1);
      }}
      onDragLeave={(event) => {
        if (isFileDrag(event)) setFileDrag((count) => Math.max(0, count - 1));
      }}
      onDragOver={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = health.kind === 'ok' ? 'copy' : 'none';
      }}
      onDrop={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        setFileDrag(0);
        if (health.kind !== 'ok') return;
        const client = { x: event.clientX, y: event.clientY };
        const files = Array.from(event.dataTransfer.files);
        // Files win: a browser that hands over the picture's bytes too has
        // given the very file. Otherwise the drag names an address.
        if (files.length > 0) {
          void dropFiles(files, client);
          return;
        }
        const transfer = event.dataTransfer;
        const read = (type: string) => transfer.getData(type);
        void dropAddresses(droppedAddresses(read), client, droppedLinks(read));
      }}
      onContextMenu={(event) => {
        // No browser menu over the chrome; text fields keep theirs.
        if (!(event.target as HTMLElement).closest('input, textarea')) event.preventDefault();
      }}
    >
      <main
        className={`canvas-frame ${fileDrag > 0 ? 'dragging-files' : ''}`}
        onPointerMove={(event) => {
          lastPointer.current = { x: event.clientX, y: event.clientY };
        }}
        onPointerLeave={() => {
          lastPointer.current = null;
        }}
        onPointerDownCapture={(event) => {
          if (event.button === 2) rightPress.current = { x: event.screenX, y: event.screenY };
        }}
        onContextMenu={(event) => {
          if ((event.target as HTMLElement).closest('input, textarea, .open-target')) return;
          event.preventDefault();
          const press = rightPress.current;
          rightPress.current = null;
          // A right-DRAG is not a click (§2B): no menu.
          if (
            press &&
            Math.hypot(event.screenX - press.x, event.screenY - press.y) >= RIGHT_CLICK_EPSILON_PX
          )
            return;
          // Drawing: the click puts the pen away (Settings → Mouse); the
          // next one opens the menu.
          const tool = useDrawTool.getState();
          if (tool.active && useAppearance.getState().rightClickEndsDrawing) {
            tool.setActive(false);
            return;
          }
          const canvas = boardCanvas.current;
          if (!canvas || !activeBoardId) return;
          const nodeId = canvas.nodeIdAt(event.clientX, event.clientY);
          const world = screenToWorld(
            event,
            renderedCamera.get(),
            canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
          );
          if (nodeId) {
            // Right-clicking outside the selection retargets it, like PureRef.
            if (!selectedNodeIds.includes(nodeId)) {
              setNoteEditingId(null);
              setSelectedNodeIds([nodeId]);
            }
            setMenu({ kind: 'selection', client: { x: event.clientX, y: event.clientY }, world });
          } else {
            // The plugin list is fetched when a menu first wants it.
            vst.wantPlugins();
            setMenu({ kind: 'canvas', client: { x: event.clientX, y: event.clientY }, world });
          }
        }}
      >
        <div id="canvas-host" ref={canvasHost} />
        {/* Everything positioned on the canvas re-renders with the painted
            camera each frame — and nothing else does. */}
        <CameraBound>
          {(camera) => (
            <>
              {guides.map((guide) => (
                <div
                  key={`${guide.axis}:${guide.at}`}
                  className={`snap-guide snap-guide--${guide.axis}`}
                  style={
                    guide.axis === 'x'
                      ? {
                          left: camera.x + guide.at * camera.zoom,
                          top: camera.y + guide.from * camera.zoom,
                          height: (guide.to - guide.from) * camera.zoom,
                        }
                      : {
                          top: camera.y + guide.at * camera.zoom,
                          left: camera.x + guide.from * camera.zoom,
                          width: (guide.to - guide.from) * camera.zoom,
                        }
                  }
                />
              ))}
              {/* §4 Editing: the one note being edited swaps its canvas sprite for
                    a DOM editor laid out with the same pretext metrics. */}
              {editingNote && (
                <NoteEditor
                  key={editingNote.id}
                  note={editingNote}
                  viewport={camera}
                  onGrow={(height) =>
                    setPreviewPatches((previous) => ({ ...previous, [editingNote.id]: { height } }))
                  }
                  onCommit={(text, height) => {
                    setPreviewPatches({});
                    saveNote(editingNote.id, text, height);
                  }}
                  onExit={() => setNoteEditingId(null)}
                />
              )}
              {residentMedia.map((id) => {
                const media = boardNodesById.get(id);
                if (!media || (media.kind !== 'video' && media.kind !== 'audio')) return null;
                return (
                  <MediaPlayer
                    key={id}
                    node={media}
                    viewport={camera}
                    selected={liveNode?.id === id}
                    autoPlay={autoPlayId === id}
                    onAutoPlayed={() => setAutoPlayId(null)}
                    handle={mediaHandle}
                  />
                );
              })}
              {liveGif && (
                <GifPlayer key={liveGif.id} node={liveGif} viewport={camera} gif={gifControls} />
              )}
              {liveStroke && (
                <StrokeJoints
                  key={liveStroke.node.id}
                  joints={liveStroke.joints}
                  shown={jointHandles(
                    liveStroke.joints,
                    {
                      ...liveStroke.stroke,
                      width: lineWidthAt(liveStroke.stroke.width, camera.zoom, boardScale()),
                    },
                    liveStroke.clip,
                  )}
                  size={jointHandlePx(camera.zoom, boardScale())}
                  viewport={camera}
                  toWorld={(client) =>
                    screenToWorld(
                      { clientX: client.x, clientY: client.y },
                      renderedCamera.get(),
                      canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
                    )
                  }
                  onPreview={(joints) =>
                    boardCanvas.current?.previewStroke(liveStroke.node.id, joints)
                  }
                  onCommit={(joints, index, client) =>
                    actions.moveJoint(liveStroke.node.id, joints, index, client)
                  }
                  onRemove={(index) =>
                    actions.reshapeStroke(
                      liveStroke.node.id,
                      liveStroke.joints.filter((_, at) => at !== index),
                      'Remove Joint',
                    )
                  }
                />
              )}
              {livePdf && (
                <PdfPlayer
                  key={livePdf.id}
                  node={livePdf}
                  viewport={camera}
                  pages={pdfPages.get(livePdf.blobHash) ?? null}
                  askPage={askPage}
                  onPage={(page) => actions.setPage(livePdf.id, page)}
                  onMenu={(client) =>
                    setMenu({
                      kind: 'selection',
                      client,
                      world: screenToWorld(
                        { clientX: client.x, clientY: client.y },
                        renderedCamera.get(),
                        canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
                      ),
                    })
                  }
                />
              )}
              {liveYoutube && (
                <YoutubePlayer
                  key={liveYoutube.node.id}
                  node={liveYoutube.node}
                  clip={liveYoutube.clip}
                  viewport={camera}
                  handle={youtubeHandle}
                  onClip={(clip, label) => actions.setClip(liveYoutube.node.id, clip, label)}
                  onMenu={(client) =>
                    setMenu({
                      kind: 'selection',
                      client,
                      world: screenToWorld(
                        { clientX: client.x, clientY: client.y },
                        renderedCamera.get(),
                        canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
                      ),
                    })
                  }
                />
              )}
              {/* §1 HOVERED — 1px 40% outline on an unselected node (any kind).
                    Replaced by the selection outline the moment that node is
                    selected. rotatedBounds() keeps the outline tight on rotated
                    nodes. */}
              {hoveredNodeId &&
                !selectedNodeIds.includes(hoveredNodeId) &&
                (() => {
                  const node = boardNodesById.get(hoveredNodeId);
                  if (!node) return null;
                  const bounds = node.rotatedBounds();
                  return (
                    <div
                      className="hover-outline"
                      style={{
                        position: 'absolute',
                        left: camera.x + bounds.left * camera.zoom - 0.5,
                        top: camera.y + bounds.top * camera.zoom - 0.5,
                        width: (bounds.right - bounds.left) * camera.zoom,
                        height: (bounds.bottom - bounds.top) * camera.zoom,
                        // The colour tools' own rounded shape (upright only:
                        // a rotated one is outlined by its bounds).
                        borderRadius: node.rotation === 0 ? outlineRadius(node) * camera.zoom : 0,
                      }}
                    />
                  );
                })()}
              {hoveredNodeId &&
                (() => {
                  const node = boardNodesById.get(hoveredNodeId);
                  return node?.kind === 'palette' ? (
                    <PaletteHexTip
                      key={node.id}
                      node={node as SpriteNode}
                      camera={camera}
                      host={canvasHost.current}
                    />
                  ) : null;
                })()}
              {/* §0.7 / §1 MULTI-SELECTED — ONE kind-agnostic shell around the
                    whole selection (items and notes). Notes get the exact same 8
                    zones (§4 RULE 5); double-click on a lone note enters editing. */}
              {shellNodes.length > 0 && (
                <SelectionOverlay
                  nodes={shellNodes}
                  viewport={camera}
                  editing={noteEditing || orbitNode !== null}
                  locked={shellLocked}
                  cropping={
                    cropNodeId !== null &&
                    shellNodes.length === 1 &&
                    shellNodes[0]?.id === cropNodeId
                  }
                  onDoubleClick={(event) =>
                    doubleClickRef.current(
                      boardCanvas.current?.nodeIdAt(event.clientX, event.clientY) ?? null,
                    )
                  }
                  onOutsidePress={(event) => boardCanvas.current?.overlayPointerDown(event)}
                  onSwatchPress={(event) => swatchPressRef.current(event)}
                  onModelViewPress={(event) => {
                    if (!loneModel) return;
                    dragModelView(event, {
                      node: loneModel,
                      zoom: camera.zoom,
                      onPreview: (settings) => previewModel(loneModel.id, settings),
                      onCommit: (view) => actions.setModel(view, 'Orbit', [loneModel.id]),
                    });
                  }}
                  onChromePress={(event, action) =>
                    boardCanvas.current?.chromePointerDown(event, action)
                  }
                  onBodyClick={(event) => {
                    // A click (no drag) inside the box behaves like a click on
                    // bare canvas: Shift toggles the node under the pointer, a
                    // plain click narrows a multi-selection to it.
                    const nodeId = boardCanvas.current?.nodeIdAt(event.clientX, event.clientY);
                    if (!nodeId) return;
                    if (!event.shiftKey && selectedNodeIds.length === 1) {
                      paletteClickRef.current(nodeId, event.clientX, event.clientY);
                    }
                    if (event.shiftKey) {
                      setSelectedNodeIds((previous) =>
                        previous.includes(nodeId)
                          ? previous.filter((id) => id !== nodeId)
                          : [...previous, nodeId],
                      );
                    } else if (selectedNodeIds.length > 1) {
                      setSelectedNodeIds([nodeId]);
                      bringNodeToFrontRef.current(nodeId);
                    }
                  }}
                  snapTargets={(exclude) => boardCanvas.current?.snapTargets(exclude) ?? []}
                  onGuides={setGuides}
                  onPreview={(changes) =>
                    setPreviewPatches(
                      Object.fromEntries(changes.map(({ id, patch }) => [id, patch])),
                    )
                  }
                  onCommit={(changes) => {
                    setPreviewPatches({});
                    commitNodeChanges.current(changes);
                  }}
                />
              )}
              {orbitNode && orbit && (
                <ModelOrbit
                  key={orbit.session}
                  node={orbitNode}
                  viewport={camera}
                  onPreview={(settings) => previewModel(orbitNode.id, settings)}
                  onCommit={(view) =>
                    actions.setModel(view, 'Orbit', [orbitNode.id], `orbit:${orbit.session}`)
                  }
                  onBoardPress={(event, action) =>
                    boardCanvas.current?.chromePointerDown(event, action)
                  }
                />
              )}
              {panelWheel && (
                <ColorWheelPanel
                  key={panelWheel.id}
                  node={panelWheel}
                  leaving={!liveWheel}
                  viewport={camera}
                  onCommit={(patch, label) => actions.setWheel(patch, label, panelWheel.id)}
                  onCopy={actions.copyHex}
                  onDragOut={(colors, clientX, clientY) => {
                    const world = screenToWorld(
                      { clientX, clientY },
                      renderedCamera.get(),
                      canvasHost.current?.getBoundingClientRect() ?? new DOMRect(),
                    );
                    actions.createPalette(colors, world, 'Palette');
                  }}
                />
              )}
              {loneModel && (
                <ModelGizmo
                  node={loneModel}
                  viewport={camera}
                  settings={
                    modelPreview?.id === loneModel.id
                      ? modelPreview.settings
                      : (loneModel.model ?? DEFAULT_MODEL_SETTINGS)
                  }
                  onPreview={(settings) => previewModel(loneModel.id, settings)}
                  onCommit={(patch, label) => actions.setModel(patch, label, [loneModel.id])}
                />
              )}
            </>
          )}
        </CameraBound>
        {noBoards && (
          <OpenTarget
            label="New board"
            dropLabel="Drop to start a board"
            hint="or drop images and files anywhere"
            dragging={fileDrag > 0}
            onActivate={() => void newBoard('Untitled board')}
          />
        )}
        {activeBoardId && boardIsEmpty && (
          <OpenTarget
            label="Add files"
            dropLabel="Drop files"
            hint="Drop or paste images, video, audio or any file. Right-click for a note."
            dragging={fileDrag > 0}
            onActivate={actions.add_files}
          />
        )}
        {fileDrag > 0 && activeBoardId && !boardIsEmpty && (
          <div className="drop-overlay">
            <span>Drop to add here</span>
          </div>
        )}
      </main>

      {drawActive && activeBoardId && (
        <DrawToolbar
          wheelColor={wheelNode?.wheel?.base ?? null}
          onDone={() => useDrawTool.getState().setActive(false)}
        />
      )}
      <header className="chrome-top" data-tauri-drag-region>
        <div
          ref={boardCorner}
          className="chrome-corner"
          data-revealed={boardCornerShown}
          role="toolbar"
          aria-label="Board"
        >
          <div className="control-group">
            <BoardSwitcher
              boards={boards}
              activeBoardId={activeBoardId}
              activeItemCount={
                snapshot && snapshot.board.id === activeBoardId
                  ? snapshot.items.length + snapshot.notes.length
                  : null
              }
              onOpen={(boardId) => void openBoard(boardId)}
              onCreate={(name) => newBoard(name)}
              onRename={renameBoard}
              onDelete={deleteBoard}
              onSnapshots={() => setSnapshotsOpen(true)}
              file={boardFile}
              canKeepFiles={isDesktop}
              onOpenFile={() => {
                if (!isDesktop) {
                  boardFileInput.current?.click();
                  return;
                }
                void chooseBoardFileToOpen().then((path) => {
                  if (path) void openBoardFile(path);
                });
              }}
              onSaveToFile={() => {
                const board = boards.find((candidate) => candidate.id === activeBoardId);
                if (!board) return;
                void chooseBoardFileToSave(`${board.name}.ref`).then(async (path) => {
                  if (!path) return;
                  try {
                    const status = await linkBoardFile(board.id, path);
                    setBoardFile(status);
                    setNotice({
                      title: `Saved as ${status.path.split(/[\\/]/).pop()}`,
                      message: 'RefThing keeps this file up to date as you work.',
                    });
                  } catch (error) {
                    setNotice({
                      title: 'Could not save the board file',
                      message: error instanceof Error ? error.message : undefined,
                    });
                  }
                });
              }}
            />
            <span className="chrome-divider" />
            <button
              className="icon-button"
              type="button"
              aria-label="Add files"
              title={`Add files (${primaryKey}O)`}
              disabled={!activeBoardId}
              onClick={actions.add_files}
            >
              <Icon name="addFiles" />
            </button>
            <button
              className="icon-button"
              type="button"
              aria-label="Color wheel"
              title="Color wheel"
              disabled={!activeBoardId}
              onClick={actions.summonWheel}
              onContextMenu={(event) => {
                // Right-click brings it too.
                event.preventDefault();
                event.stopPropagation();
                actions.summonWheel();
              }}
            >
              <Icon name="palette" />
            </button>
            <button
              className="icon-button"
              type="button"
              aria-label="Draw"
              aria-pressed={drawActive}
              title={`Draw lines and arrows (${drawKey})`}
              disabled={!activeBoardId}
              onClick={actions.draw_tool}
            >
              <Icon name="draw" />
            </button>
            <button
              className="icon-button"
              type="button"
              aria-label="Settings"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              title="Settings"
              onClick={() => setSettingsOpen(true)}
            >
              <Icon name="gear" />
            </button>
          </div>
        </div>
        <span className="chrome-spacer" data-tauri-drag-region />
        <div ref={windowCorner} className="chrome-corner" data-revealed={windowCornerShown}>
          <WindowControls />
        </div>
      </header>

      {snapshot && (
        <SearchBar
          tags={snapshot.tags}
          filter={filter}
          onChange={setFilter}
          loading={filtered.loading}
          error={filtered.error}
          resultCount={filtered.active ? filtered.items.length + filtered.notes.length : undefined}
          onRetry={filtered.retry}
          openAt={searchAt}
          onOpen={() => setSearchAt({ x: window.innerWidth / 2 - 180, y: 64 })}
          onClose={() => setSearchAt(null)}
        />
      )}

      {/* Opening a board, adding files, importing: a quiet line, bottom centre. */}
      {status && (
        <div className="chrome-bottom">
          <div className="status-pill" role="status">
            <span className="spinner" />
            {status}
          </div>
        </div>
      )}

      {menu && (
        <BoardContextMenu
          position={menu.client}
          onClose={() => setMenu(null)}
          entries={
            menu.kind === 'selection'
              ? [
                  ...textMenu,
                  { label: 'Duplicate', action: actions.duplicate },
                  ...(() => {
                    // Phase 11: play / open / download a lone media or file item.
                    const lone = shellNodes.length === 1 ? shellNodes[0] : undefined;
                    if (!lone || lone.kind === 'note') return [];
                    if (lone.kind === 'colorwheel') return [];
                    if (lone.kind === 'vst') return vst.nodeEntries(lone);
                    // A drawn line's entries are its look (below).
                    if (lone.kind === 'stroke') return [];
                    // A video whose thumbnail couldn't be fetched has no file.
                    if (lone.kind === 'youtube' && !lone.blobHash)
                      return lone.youtube ? youtubeMenu(lone.id, lone.youtube) : [];
                    if (lone.kind === 'palette') {
                      const colors = lone.colors ?? [];
                      return [
                        { label: 'Add to Palettes', action: () => actions.addToPalettes(colors) },
                        {
                          label: 'Copy Hex Codes',
                          action: () => {
                            void navigator.clipboard
                              ?.writeText(colors.map((hex) => hex.toUpperCase()).join(', '))
                              .catch(() => undefined);
                            flash('Copied hex codes');
                          },
                        },
                      ];
                    }
                    // Nothing to sample, open or download without a file (a
                    // plugin card shown as a plain file while plugins are off).
                    if (!lone.blobHash) return [];
                    return [
                      ...(lone.kind !== 'file'
                        ? [
                            {
                              label: 'Sample Colors',
                              action: () => void actions.sampleColors(lone),
                            },
                          ]
                        : []),
                      ...(lone.kind === 'video' || lone.kind === 'audio' || lone.kind === 'gif'
                        ? [
                            {
                              label: 'Play / Pause',
                              action: () => playMediaRef.current(lone.id),
                            },
                          ]
                        : []),
                      ...(lone.kind === 'youtube' && lone.youtube
                        ? youtubeMenu(lone.id, lone.youtube)
                        : []),
                      ...(lone.kind === 'pdf' ? pdfMenu(lone) : []),
                      ...(lone.kind === 'file' || lone.kind === 'pdf'
                        ? [
                            {
                              label: vst.takesFile({ name: lone.label })
                                ? 'Load as Plugin'
                                : 'Open',
                              action: () => actions.openFile(lone),
                            },
                          ]
                        : []),
                      { label: 'Download', action: () => actions.download(lone) },
                    ];
                  })(),
                  ...modelMenu,
                  ...strokeMenu(
                    shellNodes.filter((node): node is SpriteNode => node.kind === 'stroke'),
                  ),
                  ...(shellNodes.some(
                    (node) =>
                      node.kind === 'palette' ||
                      node.kind === 'colorwheel' ||
                      node.kind === 'vst' ||
                      node.kind === 'stroke',
                  )
                    ? []
                    : [{ label: 'Restore Proportions', action: actions.restoreProportions }]),
                  ...(shellNodes.length === 1 &&
                  shellNodes[0]?.kind !== 'note' &&
                  shellNodes[0]?.kind !== 'palette' &&
                  shellNodes[0]?.kind !== 'colorwheel' &&
                  shellNodes[0]?.kind !== 'vst' &&
                  shellNodes[0]?.kind !== 'stroke'
                    ? [
                        cropNodeId === shellNodes[0]?.id
                          ? {
                              label: 'Done Cropping',
                              shortcut: 'Enter',
                              action: () => setCropNodeId(null),
                            }
                          : {
                              label: 'Crop',
                              action: () => setCropNodeId(shellNodes[0]?.id ?? null),
                            },
                        ...(shellNodes[0] && isCropped(shellNodes[0])
                          ? [{ label: 'Reset Crop', action: actions.resetCrop }]
                          : []),
                      ]
                    : []),
                  selectionGrouped
                    ? { label: 'Ungroup', shortcut: 'Ctrl+Shift+G', action: actions.ungroup }
                    : {
                        label: 'Group',
                        shortcut: 'Ctrl+G',
                        disabled: selectedItemIds.length < 2,
                        action: actions.group,
                      },
                  ...(notesOnly
                    ? []
                    : [
                        {
                          label: 'Opacity',
                          action: () => undefined,
                          choices: [1, 0.75, 0.5, 0.25].map((value) => ({
                            label: `${value * 100}%`,
                            active: shellNodes.every((node) => node.opacity === value),
                            action: () => actions.setOpacity(value),
                          })),
                        },
                      ]),
                  ...(selectionGrouped
                    ? [
                        selectionLocked
                          ? { label: 'Unlock', action: () => actions.lock(false) }
                          : { label: 'Lock', action: () => actions.lock(true) },
                      ]
                    : []),
                  ...(selectionGrouped
                    ? [
                        {
                          label: 'Group Color',
                          action: () => undefined,
                          choices: GROUP_COLORS.map(({ name, value }) => ({
                            label: name,
                            swatch: value,
                            active: selectionGroupStyle?.bg_color === value,
                            action: () =>
                              actions.setGroupStyle(value, selectionGroupStyle?.opacity ?? 0.35),
                          })),
                        },
                        ...(selectionGroupStyle?.bg_color
                          ? [
                              {
                                label: 'Group Opacity',
                                action: () => undefined,
                                choices: [0.2, 0.35, 0.6, 1].map((value) => ({
                                  label: `${Math.round(value * 100)}%`,
                                  active: selectionGroupStyle.opacity === value,
                                  action: () =>
                                    actions.setGroupStyle(selectionGroupStyle.bg_color, value),
                                })),
                              },
                            ]
                          : []),
                      ]
                    : []),
                  ...(selectedItemIds.length > 0
                    ? [
                        ...(snapshot?.tags.length
                          ? [
                              {
                                label: 'Tags',
                                action: () => undefined,
                                choices: snapshot.tags.map((tag) => ({
                                  label: tag.name,
                                  active: selectedItemIds.every((id) =>
                                    (snapshot.item_tags[id] ?? []).includes(tag.id),
                                  ),
                                  action: () => actions.toggleTag(tag.id),
                                })),
                              },
                            ]
                          : []),
                        {
                          label: 'Add Tag',
                          action: () => undefined,
                          input: { placeholder: 'Add tag…', onSubmit: actions.newTag },
                        },
                      ]
                    : []),
                  { label: 'Bring to Front', action: actions.bringToFront },
                  { label: 'Send to Back', action: actions.sendToBack },
                  { label: 'Delete', shortcut: 'Del', action: actions.delete },
                ]
              : canvasMenu
          }
        />
      )}
      {snapshotsOpen && activeBoardId && (
        <SnapshotManager
          boardId={activeBoardId}
          onClose={() => setSnapshotsOpen(false)}
          onRestored={() => openBoard(activeBoardId)}
        />
      )}
      {settingsOpen && (
        <SettingsSheet
          tags={snapshot?.tags ?? null}
          onRenameTag={renameTag}
          onDeleteTag={deleteTag}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      <Toasts toasts={toasts} />
      {pullGhost && (
        <div
          className="palette-ghost single"
          style={{ left: pullGhost.x, top: pullGhost.y, background: pullGhost.hex }}
        />
      )}
      <input
        ref={textureInput}
        className="visually-hidden"
        type="file"
        accept="image/*"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="texture-input"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          const target = pendingTexture.current;
          pendingTexture.current = null;
          if (file && target) void addTexture(file, target.channel, target.ids);
        }}
      />
      <input
        ref={fontInput}
        className="visually-hidden"
        type="file"
        accept=".ttf,.otf"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        data-testid="font-input"
        onChange={(event) => {
          const files = event.target.files ? [...event.target.files] : [];
          event.target.value = '';
          if (files.length > 0) void actions.addFonts(files);
        }}
      />
      <input
        ref={boardFileInput}
        className="visually-hidden"
        type="file"
        accept=".ref,.pur"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const files = event.target.files ? [...event.target.files] : [];
          event.target.value = '';
          if (files.length > 0) void actions.importBoards(files);
        }}
      />
      <input
        ref={fileInput}
        className="visually-hidden"
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          if (event.target.files) actions.addFiles(event.target.files);
          event.target.value = '';
        }}
      />
      {import.meta.env.DEV && LazyFpsHud && (
        <Suspense fallback={null}>
          <LazyFpsHud />
        </Suspense>
      )}
    </div>
  );
}

/** Media items that keep a (paused) player once deselected. */
const MAX_RESIDENT_MEDIA = 6;

/** A right press that travels less than this (screen px) is a click: the
 *  context menu. Further, and it's a right-drag (the window moves). */
const RIGHT_CLICK_EPSILON_PX = 3;
/** Palettes dropped this close (screen px) end to end join up. */
const JOIN_DISTANCE_PX = 18;

/** What a text slider shows on the notes before it is let go. */
type NotePreview = { ids: readonly string[]; style?: Partial<NoteStyle>; opacity?: number };

const fontLabel = (font: NoteFont) =>
  typeof font === 'string' ? NOTE_FONTS[font].label : font.family;

/** The Size slider's track, in steps, and the text sizes along it. */
const SIZE_TRACK = 200;
const [SMALLEST, LARGEST] = NOTE_LIMITS.size;
const trackToSize = (at: number) =>
  Math.round(SMALLEST * (LARGEST / SMALLEST) ** (at / SIZE_TRACK));
const sizeToTrack = (size: number) =>
  Math.round((Math.log(size / SMALLEST) / Math.log(LARGEST / SMALLEST)) * SIZE_TRACK);

/** Note text colours (plus Automatic: the theme's flip, or contrast with a
 *  fill). Board content, so fixed across themes. */
const NOTE_TEXT_COLORS: { name: string; value: string }[] = [
  { name: 'Ink', value: '#1f2622' },
  { name: 'White', value: '#f4f6f4' },
  { name: 'Gray', value: '#8d9891' },
  { name: 'Red', value: '#d9534f' },
  { name: 'Amber', value: '#e6a23c' },
  { name: 'Green', value: '#4caf6a' },
  { name: 'Blue', value: '#4a90d9' },
  { name: 'Violet', value: '#9b6bd6' },
];

/** Note fills (plus No fill: text only, over the board). */
const NOTE_FILLS: { name: string; value: string }[] = [
  { name: 'Paper', value: '#f4f6f4' },
  { name: 'Charcoal', value: '#2b2f2d' },
  { name: 'Sticky', value: '#f5e7ad' },
  { name: 'Rose', value: '#f3c9c3' },
  { name: 'Mint', value: '#cde8d3' },
  { name: 'Sky', value: '#c8ddf3' },
  { name: 'Lavender', value: '#dfd3f3' },
];

const isCropped = (node: CanvasNode) =>
  node.crop.x > 0 || node.crop.y > 0 || node.crop.w < 1 || node.crop.h < 1;

/** Group background swatches (§5B). `null` = no background. */
const GROUP_COLORS: { name: string; value: string | null }[] = [
  { name: 'No background', value: null },
  { name: 'Slate', value: '#5b6572' },
  { name: 'Red', value: '#d9534f' },
  { name: 'Amber', value: '#e6a23c' },
  { name: 'Green', value: '#5cb85c' },
  { name: 'Blue', value: '#4a90d9' },
  { name: 'Violet', value: '#9b6bd6' },
];

/** A board's saved camera, or null when it was never framed. */
/** Everything on a board as one rect: its items' boxes and its notes. */
function boardExtent(content: Pick<BoardSnapshot, 'items' | 'notes'>) {
  return unionRect([
    ...content.items.map((item) => ({
      left: item.x,
      top: item.y,
      right: item.x + item.width,
      bottom: item.y + item.height,
    })),
    ...content.notes.map((note) => noteToNode(note).rotatedBounds()),
  ]);
}

function savedViewport(value: unknown): ViewportState | null {
  if (typeof value !== 'object' || value === null) return null;
  const { x, y, zoom } = value as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof zoom !== 'number') return null;
  return { x, y, zoom };
}

/** A drag we take: files, or a browser's picture or link (an address). A
 *  text field keeps a drag of words within it. */
const isFileDrag = (event: React.DragEvent) => {
  const types = event.dataTransfer.types;
  if (types.includes('Files')) return true;
  if (!carriesAddress(types)) return false;
  const target = event.target as HTMLElement | null;
  return !target?.closest?.('input, textarea, [contenteditable="true"]');
};

/** An address short enough for a notice: its host and the end of its path. */
const shortAddress = (address: string) => {
  if (address.startsWith('data:')) return 'a picture in the page';
  try {
    const url = new URL(address);
    const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
    const name = last.length > 32 ? `${last.slice(0, 31)}…` : last;
    return name ? `${url.host}/…/${name}` : url.host;
  } catch {
    return address.slice(0, 48);
  }
};
