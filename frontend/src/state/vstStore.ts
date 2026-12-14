import { create } from 'zustand';
import {
  fetchVstPlugins,
  scanVstPlugins,
  syncVstGraph,
  type VstDevice,
  type VstGraph,
  type VstHostState,
  type VstPlugin,
  type VstPluginList,
} from '@/api/client';
import type { VstNodeStatus } from '@/vst/items';

/**
 * What the plugin host last said: the installed plugins (its scan) and what
 * became of the open board's plugin items. The board itself — which plugins,
 * which cables — lives in the board store like every other item; this is
 * only the part that isn't board data (docs/architecture.md → Plugins).
 */
type VstState = {
  /** Whether this server can run plugins at all; null until first asked. */
  available: boolean | null;
  plugins: VstPlugin[];
  /** Plugin files a scan gave up on. */
  skipped: string[];
  scanned: boolean;
  /** The list is being fetched, or the plugin folders looked through. */
  listing: 'idle' | 'loading' | 'scanning';
  /** How many plugins may run at once (Settings), and the hard cap. */
  limit: number;
  maxLimit: number;
  /** By plugin item id: the answer to the last graph request. */
  nodes: Record<string, VstNodeStatus>;
  host: VstHostState | null;
  /** The audio device the graph plays through (none while nothing is loaded). */
  device: VstDevice | null;
  deviceError: string | null;
  /** Why the host isn't running the board, when it isn't. */
  error: string | null;
  /** A graph request is on its way. */
  syncing: boolean;
  /** The plugin whose editor is live in the app's window (vst/live.ts). */
  live: string | null;
  setLive: (itemId: string | null) => void;
  /** Fetch the plugin list once (again with `force`). A list never scanned
   *  is scanned, and so is one the plugin folders have changed under —
   *  nobody has to ask for a scan. */
  loadPlugins: (force?: boolean) => Promise<void>;
  /** Look through the plugin folders again. */
  scan: () => Promise<VstPluginList | null>;
  /** Have the host run `boardId`'s plugins. Requests run one at a time, in
   *  the order asked. Resolves to null when the request failed. */
  sync: (
    boardId: string | null,
    options?: { reload?: string; restart?: boolean },
  ) => Promise<VstGraph | null>;
  /** A plugin's window opened or closed. */
  setOpen: (itemId: string, open: boolean) => void;
  setLimit: (limit: number) => void;
};

const message = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

// Graph requests, one after another: each answer is the whole truth, so a
// later one must never be overtaken by an earlier.
let chain: Promise<unknown> = Promise.resolve();
let waiting = 0;

export const useVstStore = create<VstState>((set, get) => {
  const took = (list: VstPluginList) =>
    set({
      available: list.available,
      plugins: [...list.plugins].sort((a, b) => a.name.localeCompare(b.name)),
      skipped: list.skipped,
      scanned: list.scanned,
      limit: list.limit,
      maxLimit: list.max_limit,
      listing: 'idle',
    });
  return {
    available: null,
    plugins: [],
    skipped: [],
    scanned: false,
    listing: 'idle',
    limit: 10,
    maxLimit: 10,
    nodes: {},
    host: null,
    device: null,
    deviceError: null,
    error: null,
    syncing: false,
    live: null,
    setLive(itemId) {
      if (get().live !== itemId) set({ live: itemId });
    },
    async loadPlugins(force = false) {
      const state = get();
      if (state.listing !== 'idle' || (state.available !== null && !force)) return;
      set({ listing: 'loading' });
      try {
        const list = await fetchVstPlugins();
        took(list);
        // First time on this machine, or plugins were installed or removed
        // since the last look: look again without being asked.
        if (list.available && (!list.scanned || list.stale)) await get().scan();
      } catch {
        // Unreachable: asked again the next time the list is wanted.
        set({ listing: 'idle' });
      }
    },
    async scan() {
      if (get().listing === 'scanning') return null;
      set({ listing: 'scanning' });
      try {
        const list = await scanVstPlugins();
        took(list);
        return list;
      } catch (error) {
        set({ listing: 'idle', error: message(error, 'The plugin scan failed') });
        return null;
      }
    },
    sync(boardId, options = {}) {
      const run = async (): Promise<VstGraph | null> => {
        try {
          const graph = await syncVstGraph({ board_id: boardId, ...options });
          set((state) => ({
            nodes: Object.fromEntries(graph.nodes.map((node) => [node.id, node])),
            host: graph.host,
            device: graph.device,
            deviceError: graph.device_error ?? null,
            error: graph.error ?? null,
            limit: graph.limit,
            // No host and no reason: this server has none.
            available: graph.host === 'unavailable' && !graph.error ? false : state.available,
          }));
          return graph;
        } catch (error) {
          set({ error: message(error, 'The plugin host didn’t answer') });
          return null;
        } finally {
          waiting -= 1;
          if (waiting === 0) set({ syncing: false });
        }
      };
      waiting += 1;
      set({ syncing: true });
      const result = chain.then(run);
      chain = result;
      return result;
    },
    setOpen(itemId, open) {
      const node = get().nodes[itemId];
      if (node && node.open !== open) {
        set((state) => ({ nodes: { ...state.nodes, [itemId]: { ...node, open } } }));
      }
    },
    setLimit(limit) {
      set({ limit });
    },
  };
});
