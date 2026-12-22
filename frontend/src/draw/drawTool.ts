import { create } from 'zustand';
import { DEFAULT_STYLE, type StrokeStyle } from './strokes';

const KEY = 'refthing.draw';

/** The draw tool: whether it is on, and the style the next line takes
 *  (kept between sessions; smoothing on unless turned off). */
type DrawTool = {
  active: boolean;
  style: StrokeStyle;
  setActive: (active: boolean) => void;
  setStyle: (patch: Partial<StrokeStyle>) => void;
};

function load(): StrokeStyle {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const saved = raw ? (JSON.parse(raw) as Partial<StrokeStyle>) : {};
    return { ...DEFAULT_STYLE, ...saved };
  } catch {
    return DEFAULT_STYLE;
  }
}

export const useDrawTool = create<DrawTool>((set, get) => ({
  active: false,
  style: load(),
  setActive: (active) => set({ active }),
  setStyle: (patch) => {
    const style = { ...get().style, ...patch };
    try {
      globalThis.localStorage?.setItem(KEY, JSON.stringify(style));
    } catch {
      // Private mode / no storage: the style lasts this session.
    }
    set({ style });
  },
}));
