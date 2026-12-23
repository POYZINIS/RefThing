import { CLIENT_ID } from '@/api/clientId';
import type { VstNodeStatus } from '@/vst/items';
export interface HealthStatus {
  status: string;
  version: string;
}

export interface BoardSummary {
  id: string;
  name: string;
  item_count: number;
  updated_at: number;
}

export interface Board {
  id: string;
  name: string;
  seq: number;
  viewport_state: unknown;
  created_at: number;
  updated_at: number;
}

export interface Item {
  id: string;
  board_id: string;
  type: string;
  blob_hash: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  z_index: number;
  group_id: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export interface Note {
  id: string;
  board_id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  z_index: number;
  content_json: unknown;
  bg_color: string | null;
  opacity: number;
  created_at: number;
  updated_at: number;
}

export interface Group {
  id: string;
  board_id: string;
  parent_group_id: string | null;
  name: string;
  collapsed: boolean;
  bg_color: string | null;
  opacity: number;
  created_at: number;
  /** §6 RULE 3: no group-level transforms while locked. */
  locked: boolean;
}

export interface BlobInfo {
  hash: string;
  original_filename: string | null;
  mime_type: string;
  byte_size: number;
  width: number | null;
  height: number | null;
  created_at: number;
  /** `rev`: the renderer revision that made a level (absent: 0) — part of
   *  a poster's URL, so a redrawn one never shows from cache. */
  levels: Record<string, { width: number; height: number; rev?: number }>;
}

export interface Tag {
  id: string;
  name: string;
  color: string | null;
}

export interface BoardSnapshot {
  board: Board;
  seq: number;
  items: Item[];
  groups: Group[];
  notes: Note[];
  tags: Tag[];
  item_tags: Record<string, string[]>;
  blobs: BlobInfo[];
}

export interface IngestResponse {
  seq: number;
  items: Array<{
    item_id: string;
    blob_hash: string;
    mime_type: string;
    width: number;
    height: number;
    dedup: boolean;
    poster: string;
    /** The created item and its blob, as a snapshot holds them (shown at
     *  once, no board refetch). */
    item: Item;
    blob: BlobInfo | null;
  }>;
}

export type ItemPatch = Partial<
  Pick<Item, 'x' | 'y' | 'width' | 'height' | 'rotation' | 'z_index' | 'group_id' | 'metadata'>
> & {
  add_tag_ids?: string[];
  remove_tag_ids?: string[];
};

/**
 * Server-side batch op variants (`kind` is the serde tag, snake_case — see
 * docs/api.md). Variants with `op_id` are the batch protocol
 * (`POST .../items/batch` and client→server WS); the rest only ever appear in
 * `/changes` event replays / WS diffs — clients never send them.
 */
export type BatchOp =
  | { kind: 'move'; op_id: string; item_ids: string[]; dx: number; dy: number }
  | { kind: 'update'; op_id: string; item_id: string; fields: ItemPatch }
  | { kind: 'delete'; op_id: string; item_ids: string[] }
  | { kind: 'set_group'; op_id: string; item_ids: string[]; group_id: string | null }
  | { kind: 'set_z'; op_id: string; order: string[] }
  | { kind: 'restore_item'; op_id: string; item: Item; tag_ids: string[] }
  | { kind: 'put_note'; op_id: string; note: Note }
  | { kind: 'delete_notes'; op_id: string; note_ids: string[] }
  | { kind: 'restore_group'; op_id: string; group: Group }
  | { kind: 'remove_group'; op_id: string; group_id: string }
  | { kind: 'set_group_locked'; op_id: string; group_id: string; locked: boolean }
  | {
      kind: 'set_group_style';
      op_id: string;
      group_id: string;
      bg_color: string | null;
      opacity: number;
    }
  | { kind: 'create'; item: Item }
  | { kind: 'create_note'; note: Note }
  | { kind: 'update_note'; note: Note }
  | { kind: 'delete_note'; id: string }
  | { kind: 'create_group'; group: Group }
  | { kind: 'update_group'; group: Group }
  | { kind: 'delete_group'; id: string };

/** Ops a client may send in a batch — exactly the ones carrying `op_id`. */
export type BatchRequestOp = Extract<BatchOp, { op_id: string }>;

export interface BatchRequest {
  base_seq: number;
  client_id: string;
  ops: BatchRequestOp[];
}

export interface BoardEvent {
  seq: number;
  origin: string | null;
  ops: BatchOp[];
  created_at: number;
}

export interface ChangesResponse {
  seq: number;
  events: BoardEvent[];
}

/** A non-2xx API response: HTTP status plus the error envelope's `code`
 *  (docs/api.md → Error envelope), e.g. `seq_conflict`. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

async function request<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const response = await fetch(input, init);
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    let code: string | null = null;
    try {
      const body = (await response.json()) as { error?: { message?: string; code?: string } };
      message = body.error?.message ?? message;
      code = body.error?.code ?? null;
    } catch {
      // Keep the HTTP status when the response is not JSON.
    }
    throw new ApiError(message, response.status, code);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export function fetchHealth(): Promise<HealthStatus> {
  return request<HealthStatus>('/api/health');
}

export function createSession(): Promise<{ user_id: string; token: string }> {
  return request<{ user_id: string; token: string }>('/api/auth/session', { method: 'POST' });
}

export function listBoards(): Promise<BoardSummary[]> {
  return request<BoardSummary[]>('/api/boards');
}

export function createTag(name: string, color?: string | null): Promise<Tag> {
  return request<Tag>('/api/tags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, color: color ?? null }),
  });
}

export function updateTag(
  tagId: string,
  patch: { name?: string; color?: string | null },
): Promise<Tag> {
  return request<Tag>(`/api/tags/${tagId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export function deleteTag(tagId: string): Promise<void> {
  return request<void>(`/api/tags/${tagId}`, { method: 'DELETE' });
}

/** A single FTS5 full-text search result (Phase 6). */
export interface SearchResult {
  item_id: string;
  rank: number;
  snippet: string;
  kind: 'filename' | 'note' | 'tag' | 'colour' | 'duplicate';
}

/** Full-text search a board (Phase 6 FTS5). */
export function searchBoard(boardId: string, query: string): Promise<SearchResult[]> {
  return request<SearchResult[]>(`/api/boards/${boardId}/search?q=${encodeURIComponent(query)}`);
}

/** Colour search — find items with matching dominant colour (Phase 6). */
export function searchColour(boardId: string, hex: string): Promise<SearchResult[]> {
  return request<SearchResult[]>(
    `/api/boards/${boardId}/search-colour?colour=${encodeURIComponent(hex)}`,
  );
}

/** Find perceptual-hash duplicates on a board (Phase 6). */
export function findDuplicates(boardId: string): Promise<SearchResult[]> {
  return request<SearchResult[]>(`/api/boards/${boardId}/duplicates`);
}

/** A new board; with `fileFolder` (desktop), kept as a `.ref` file there. */
export function createBoard(name: string, fileFolder?: string): Promise<Board> {
  return request<Board>('/api/boards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fileFolder ? { name, file_folder: fileFolder } : { name }),
  });
}

export function fetchBoard(boardId: string): Promise<BoardSnapshot> {
  return request<BoardSnapshot>(`/api/boards/${boardId}`);
}

export function renameBoard(boardId: string, name: string): Promise<Board> {
  return request<{ board: Board }>(`/api/boards/${boardId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, client_id: CLIENT_ID }),
  }).then((result) => result.board);
}

export function deleteBoard(boardId: string): Promise<void> {
  return request<void>(`/api/boards/${boardId}`, { method: 'DELETE' });
}

export function updateBoardViewport(boardId: string, viewportState: unknown): Promise<Board> {
  return request<{ board: Board }>(`/api/boards/${boardId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    // client_id: our own echo on the WebSocket is recognised, not refetched.
    body: JSON.stringify({ viewport_state: viewportState, client_id: CLIENT_ID }),
  }).then((result) => result.board);
}

/** Upload files onto a board. `at` (world) places them all there; without it
 *  the server cascades them from the origin. */
export async function ingestFiles(
  boardId: string,
  files: File[],
  at?: { x: number; y: number },
): Promise<IngestResponse> {
  const form = new FormData();
  if (at) {
    form.append('meta', JSON.stringify(Object.fromEntries(files.map((file) => [file.name, at]))));
  }
  for (const file of files) {
    form.append('files', file, file.name);
  }
  return request<IngestResponse>(`/api/boards/${boardId}/items:ingest`, {
    method: 'POST',
    body: form,
  });
}

/** What `items:fetch` downloaded, and the addresses it could not. */
export interface FetchResponse extends IngestResponse {
  failed: Array<{ url: string; reason: string }>;
}

/** Addresses dragged in from a web browser: the server downloads each and
 *  lands it like a dropped file, from `at` (world) on. */
export function fetchUrls(
  boardId: string,
  urls: string[],
  at?: { x: number; y: number },
): Promise<FetchResponse> {
  return request<FetchResponse>(`/api/boards/${boardId}/items:fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls, x: at?.x, y: at?.y }),
  });
}

/** What the server found out about a YouTube video: its title, and its
 *  thumbnail stored as a blob (either may be missing — offline, say). */
export interface ResolvedVideo {
  id: string;
  title: string | null;
  author: string | null;
  thumb: BlobInfo | null;
}

export function resolveYoutube(id: string): Promise<ResolvedVideo> {
  return request<ResolvedVideo>('/api/youtube:resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
}

/** What `POST /api/boards:import` brought across into its new board. */
export interface ImportResult {
  board_id: string;
  name: string;
  images: number;
  notes: number;
  /** What the file held that RefThing could not bring in, in words. */
  skipped: string[];
  /** The file was already a board's own: that board, not a new one. */
  reopened: boolean;
}

/** A board file (RefThing's `.ref`, or PureRef 2's `.pur`) → a new board. */
export function importBoard(file: File): Promise<ImportResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  return request<ImportResult>('/api/boards:import', { method: 'POST', body: form });
}

/** A stored file with no item of its own (a 3D model's texture, a font). */
export interface StoredBlob {
  hash: string;
  mime_type: string;
  byte_size: number;
}

/** Store an image as a blob (no item): a 3D model's texture, which the
 *  model then refers to by hash from its metadata. */
export function uploadTexture(file: File): Promise<StoredBlob> {
  const form = new FormData();
  form.append('file', file, file.name);
  return request<StoredBlob>('/api/blobs', { method: 'POST', body: form });
}

/** Store a font file as a blob; notes set in it refer to it by hash. */
export const uploadFont: (file: File) => Promise<StoredBlob> = uploadTexture;

/** A copy of a stored file's original under its own name, on this machine
 *  (what the desktop opens in the default app). Programs and scripts are
 *  refused. */
export function openCopy(hash: string): Promise<{ path: string }> {
  return request<{ path: string }>(`/api/blobs/${hash}/open-copy`, { method: 'POST' });
}

/** Board files RefThing imports whole, as new boards. */
export const isBoardFile = (file: File) => /\.(ref|pur)$/i.test(file.name);

/** A board's `.ref` file on disk, which RefThing keeps written in the
 *  background (everything is saved to the database as it happens; this is
 *  the board as a file of its own). */
export interface BoardFileStatus {
  path: string;
  /** The file holds the board as it is now. */
  saved: boolean;
  /** Why the last write failed, until one succeeds. */
  error: string | null;
}

export function fetchBoardFile(boardId: string): Promise<BoardFileStatus | null> {
  return request<BoardFileStatus | null>(`/api/boards/${boardId}/file`);
}

/** Keep board `boardId` in the `.ref` file at `path` (written now). */
export function linkBoardFile(boardId: string, path: string): Promise<BoardFileStatus> {
  return request<BoardFileStatus>(`/api/boards/${boardId}/file`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
}

/** Where boards are kept as `.ref` files (Settings → Board files); null
 *  when boards get files only when asked (the browser build). */
export function fetchBoardsFolder(): Promise<{ folder: string | null }> {
  return request<{ folder: string | null }>('/api/settings/boards-folder');
}

/** A new boards folder: new boards go there, and the files in the previous
 *  one move with it. */
export function setBoardsFolder(folder: string): Promise<{ folder: string | null }> {
  return request<{ folder: string | null }>('/api/settings/boards-folder', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder }),
  });
}

export interface OpenedBoardFile {
  board_id: string;
  name: string;
  /** It was already this board's file (opened again). */
  reused: boolean;
}

/** Open the `.ref` file at `path` (desktop): its board, kept in it. */
export function openBoardFile(path: string): Promise<OpenedBoardFile> {
  return request<OpenedBoardFile>('/api/boards:open-file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
}

/** The board as a `.ref` download (the browser, which can't keep a file). */
export const boardDownloadUrl = (boardId: string) => `/api/boards/${boardId}/download.ref`;

export function blobUrl(hash: string, level = 'full'): string {
  return `/blob/${hash}/${level}`;
}

export function submitBatch(boardId: string, requestBody: BatchRequest): Promise<{ seq: number }> {
  return request<{ seq: number }>(`/api/boards/${boardId}/items/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });
}

export function fetchChanges(boardId: string, since: number): Promise<ChangesResponse> {
  return request<ChangesResponse>(`/api/boards/${boardId}/changes?since=${since}`);
}

// ------------------------------------------------------------- plugins (VST)

/** An installed plugin, as the plugin host's scan found it. */
export interface VstPlugin {
  /** The scan's id for it (what a plugin item stores; never a path). */
  uid: string;
  name: string;
  vendor: string;
  version: string;
  category: string;
  instrument: boolean;
  /** The name of the file it is in (`Vital.vst3`) — never where that is. */
  file?: string;
}

export interface VstPluginList {
  /** False: this server has no plugin host, so plugins are off. */
  available: boolean;
  plugins: VstPlugin[];
  /** Plugin files a scan gave up on (they crashed it). */
  skipped: string[];
  /** The plugin folders have been looked through at least once. */
  scanned: boolean;
  /** Plugins were installed or removed since that look: the list is to be
   *  scanned again. */
  stale: boolean;
  limit: number;
  max_limit: number;
}

export interface VstDevice {
  name: string;
  sample_rate: number;
  buffer_size: number;
}

export interface VstAudio {
  available: boolean;
  /** Output devices by name. */
  outputs: string[];
  /** The chosen one; null: the system's default. */
  output: string | null;
  /** The device open right now (none while no plugin is loaded). */
  device: VstDevice | null;
  device_error?: string | null;
  midi_inputs: string[];
  limit: number;
  max_limit: number;
}

export type VstHostState = 'running' | 'idle' | 'stopped' | 'unavailable';

export interface VstGraph {
  board_id: string | null;
  host: VstHostState;
  nodes: VstNodeStatus[];
  device: VstDevice | null;
  device_error?: string;
  error?: string;
  limit: number;
}

/** The installed plugins, as last scanned. */
export function fetchVstPlugins(): Promise<VstPluginList> {
  return request<VstPluginList>('/api/vst');
}

/** Look through the system's plugin folders again (takes as long as the
 *  plugins take to answer). */
export function scanVstPlugins(): Promise<VstPluginList> {
  return request<VstPluginList>('/api/vst/scan', { method: 'POST' });
}

/** Show the folder the system's plugins are in, in the file manager. The
 *  server knows which folder that is: nothing here names one. */
export function openVstFolder(): Promise<void> {
  return request<void>('/api/vst/folder', { method: 'POST' });
}

export function fetchVstAudio(): Promise<VstAudio> {
  return request<VstAudio>('/api/vst/audio');
}

/** Change the output device (`null`: the system's default) and/or how many
 *  plugins may run. Only what is named changes. */
export function setVstAudio(patch: { output?: string | null; limit?: number }): Promise<VstAudio> {
  return request<VstAudio>('/api/vst/audio', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

/** Make the host run this board's plugins, cabled as the board says (and
 *  no others). `reload`: a plugin to try again though it failed or crashed;
 *  `restart`: start the host again though it keeps stopping. */
export function syncVstGraph(body: {
  board_id: string | null;
  reload?: string;
  restart?: boolean;
}): Promise<VstGraph> {
  return request<VstGraph>('/api/vst/graph', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Open a loaded plugin's window. `generic`: ours stands in for its own. */
export function openVstEditor(itemId: string): Promise<{ generic: boolean }> {
  return request<{ generic: boolean }>(`/api/vst/nodes/${itemId}/editor`, { method: 'POST' });
}

export function closeVstEditor(itemId: string): Promise<void> {
  return request<void>(`/api/vst/nodes/${itemId}/editor`, { method: 'DELETE' });
}

/** Play a short note into every loaded instrument (to hear the chain). */
export function playVstNote(): Promise<void> {
  return request<void>('/api/vst/note', { method: 'POST' });
}

/** A plugin's own editor, as the host shows it: its size in logical pixels
 *  (what its node takes at 100%), and physical pixels to one of them. */
export interface VstEditor {
  w: number;
  h: number;
  scale: number;
  /** How much larger than its own size the plugin is drawing it now (to
   *  match its node on screen). */
  zoom: number;
  /** The plugin draws its editor at its own size only. */
  fixed: boolean;
  /** The host's plain controls stand in for an editor the plugin lacks. */
  generic: boolean;
  /** It has a place in the app's window (see `placeVstEditor`)… */
  placed: boolean;
  /** …and is there right now: the pointer is on it. */
  shown: boolean;
}

/** What asking for a picture of a plugin's editor gave. */
export type VstFrameAnswer = {
  /** Null: the editor is in a window of its own, or isn't known yet. */
  editor: VstEditor | null;
  windowed: boolean;
  /** A new picture (JPEG) and its tag; absent when the one named by `tag`
   *  still stands, or when there is none to give yet. */
  picture?: { blob: Blob; tag: string };
};

function editorOf(header: string | null): { editor: VstEditor | null; windowed: boolean } {
  try {
    const value = JSON.parse(header ?? 'null') as Partial<VstEditor> & { windowed?: boolean };
    if (value?.windowed === true) return { editor: null, windowed: true };
    const { w, h, scale, zoom } = value ?? {};
    if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
      return {
        editor: {
          w,
          h,
          scale: typeof scale === 'number' && scale > 0 ? scale : 1,
          zoom: typeof zoom === 'number' && zoom > 0 ? zoom : 1,
          fixed: value.fixed === true,
          generic: value.generic === true,
          placed: value.placed === true,
          shown: value.shown === true,
        },
        windowed: false,
      };
    }
  } catch {
    // Not ours: nothing known.
  }
  return { editor: null, windowed: false };
}

/**
 * A picture of a plugin's editor as it draws itself now, `width` physical
 * px across at most. `tag` names the picture already held: it isn't sent
 * again. Rejects when the plugin isn't loaded.
 */
export async function fetchVstFrame(
  itemId: string,
  width: number,
  tag: string | null,
  signal?: AbortSignal,
): Promise<VstFrameAnswer> {
  const response = await fetch(`/api/vst/nodes/${itemId}/frame?width=${Math.round(width)}`, {
    cache: 'no-store',
    headers: tag ? { 'If-None-Match': tag } : undefined,
    signal,
  });
  if (!response.ok && response.status !== 304) {
    throw new ApiError(`${response.status} ${response.statusText}`, response.status, null);
  }
  const answer: VstFrameAnswer = editorOf(response.headers.get('x-vst-editor'));
  const newTag = response.headers.get('etag');
  if (response.status === 200 && newTag) {
    answer.picture = { blob: await response.blob(), tag: newTag };
  }
  return answer;
}

/** Where a plugin's editor goes in the app's window: physical px from the
 *  page's top-left corner; rectangles are `[x, y, width, height]`. */
export type VstPlacement = {
  x: number;
  y: number;
  /** How large its node shows it: the plugin draws it that size. */
  width: number;
  height: number;
  /** The part of the page it may cover. */
  visible: [number, number, number, number];
  /** Parts of that the app keeps for itself (chrome and nodes lying over it). */
  holes: [number, number, number, number][];
  /** The mouse buttons that are the board's even on the editor (bit 0 the
   *  left, 1 the middle, 2 the right): the host hands a press of one to the
   *  page, never to the plugin. */
  board_buttons: number;
};

/** What the host made of a placement. */
export type VstPlaced = {
  /** It has its place: the host shows it there while the pointer is on it. */
  placed: boolean;
  /** It is in a window of its own. */
  windowed: boolean;
  /** The plugin was asked for that size and hasn't answered: ask again. */
  pending?: boolean;
  /** The plugin draws its editor at its own size only. */
  fixed?: boolean;
  /** The plugin host is an older one, which can't do this. */
  unsupported?: boolean;
};

/** Give a plugin's own editor its place over its node in the app's window:
 *  the host shows it there — live — whenever the pointer is over it.
 *  `placed: false`: it can't be (no window, nothing of it would show, or
 *  the plugin won't draw it that size). */
export function placeVstEditor(itemId: string, at: VstPlacement): Promise<VstPlaced> {
  return request(`/api/vst/nodes/${itemId}/place`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(at),
  });
}

/** Take a plugin's editor out of the app's window again. */
export function parkVstEditor(itemId: string): Promise<void> {
  return request<void>(`/api/vst/nodes/${itemId}/place`, { method: 'DELETE', keepalive: true });
}

export type BoardSocketEvent =
  | { type: 'hello'; board_id: string; seq: number; server_time: number }
  | { type: 'diff'; board_id: string; seq: number; origin: string | null; ops: BatchOp[] }
  | { type: 'resync'; seq: number }
  | { type: 'job'; kind: string; payload: unknown }
  /** The server's answer to a frame sent on this socket (it is receive-only,
   *  so this client never causes one). */
  | { type: 'error'; code: string; message: string };

/** The board's live stream. Receive-only: writes go through `submitBatch`
 *  (BatchQueue), and the server refuses any frame sent here. */
export class BoardSocket {
  private readonly socket: WebSocket;

  constructor(
    boardId: string,
    since: number,
    clientId: string,
    private readonly onEvent: (event: BoardSocketEvent) => void,
  ) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.socket = new WebSocket(
      `${protocol}//${window.location.host}/api/boards/${boardId}/ws?client_id=${clientId}&since=${since}`,
    );
    this.socket.addEventListener('message', (message) => {
      try {
        this.onEvent(JSON.parse(message.data as string) as BoardSocketEvent);
      } catch {
        // Ignore malformed server frames; the REST snapshot remains authoritative.
      }
    });
  }

  close(): void {
    this.socket.close();
  }
}

/** The user's `bindings.toml` override from the data folder, or null. */
export async function fetchBindingsOverride(): Promise<string | null> {
  const response = await fetch('/api/settings/bindings');
  if (response.status === 204 || response.status === 404) return null;
  if (!response.ok)
    throw new ApiError(`${response.status} ${response.statusText}`, response.status, null);
  return response.text();
}
