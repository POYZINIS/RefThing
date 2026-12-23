import { create } from 'zustand';
import { blobUrl, uploadFont } from '@/api/client';
import {
  type CustomFont,
  customFont,
  customFontCss,
  type FontFile,
  fontsChanged,
} from '@/canvas/nodes/noteText';
import { readFont, withFile } from './sfnt';

/**
 * Fonts the user added. The files are blobs on the server; a note names the
 * ones it uses (`content_json.style.font`), so they travel with its board.
 * This list — what the Font menu offers — is kept per machine.
 */

const KEY = 'refthing.fonts';

type FontLibrary = {
  added: CustomFont[];
  /** Goes up when a font finishes loading: text drawn before is stale. */
  loaded: number;
  /** Store font files; returns the family of the last. */
  add: (files: File[]) => Promise<CustomFont | null>;
  /** Off the menu's list. Notes already set in it keep it. */
  remove: (family: string) => void;
};

function load(): CustomFont[] {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '[]');
    return Array.isArray(saved) ? saved.flatMap((font) => customFont(font) ?? []) : [];
  } catch {
    return [];
  }
}

function save(added: CustomFont[]): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(added));
  } catch {
    // Storage blocked: the list lasts this session.
  }
}

export const useFonts = create<FontLibrary>((set, get) => ({
  added: load(),
  loaded: 0,
  add: async (files) => {
    let last: CustomFont | null = null;
    for (const file of files) {
      const bytes = await file.arrayBuffer();
      const { family, weight, italic } = readFont(bytes);
      // The browser refuses a damaged font here, before it is stored.
      await new FontFace('RefThing check', bytes).load().catch(() => {
        throw new Error('The file is damaged.');
      });
      const { hash } = await uploadFont(file);
      const added = get().added;
      const font = withFile(
        added.find((other) => other.family === family) ?? { family, files: [] },
        { hash, weight, italic },
      );
      last = customFont(font);
      if (!last) throw new Error('Its name can’t be used.');
      const next = [...added.filter((other) => other.family !== last?.family), last].sort((a, b) =>
        a.family.localeCompare(b.family),
      );
      save(next);
      set({ added: next });
      await ensureFonts([last]);
    }
    return last;
  },
  remove: (family) => {
    const added = get().added.filter((font) => font.family !== family);
    save(added);
    set({ added });
  },
}));

const requested = new Map<string, Promise<void>>();

/** Load these fonts' files, each once. Text shows in the plain font until
 *  they are in, and `loaded` goes up when they are. */
export async function ensureFonts(fonts: readonly CustomFont[]): Promise<void> {
  await Promise.all(
    fonts.flatMap((font) =>
      font.files.map((file) => {
        const key = `${font.family}/${file.hash}`;
        const known = requested.get(key);
        if (known) return known;
        const loading = loadFile(font.family, file);
        requested.set(key, loading);
        return loading;
      }),
    ),
  );
}

async function loadFile(family: string, { hash, weight, italic }: FontFile): Promise<void> {
  const face = new FontFace(customFontCss(family), `url("${blobUrl(hash, 'full')}")`, {
    weight: weight[0] === weight[1] ? `${weight[0]}` : `${weight[0]} ${weight[1]}`,
    style: italic ? 'italic' : 'normal',
  });
  try {
    await face.load();
  } catch {
    return; // The file is missing: its text stays in the plain font.
  }
  document.fonts.add(face);
  fontsChanged();
  useFonts.setState(({ loaded }) => ({ loaded: loaded + 1 }));
}
