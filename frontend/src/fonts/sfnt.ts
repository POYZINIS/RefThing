import type { CustomFont, FontFile } from '@/canvas/nodes/noteText';

/**
 * What a font file says about itself (pure): its family, the weights it can
 * draw and whether it is an italic. Reads `.ttf` / `.otf` tables only — the
 * browser does the drawing, and checks the file, itself.
 */

export type FontInfo = {
  family: string;
  /** Lightest and heaviest: apart in a variable font, else the same. */
  weight: [number, number];
  italic: boolean;
};

const NOT_A_FONT = 'It isn’t a .ttf or .otf font.';
const TYPES = new Set([0x00010000, 0x4f54544f /* OTTO */]);

/** Reads a font file. Throws (a sentence for the user) on anything else. */
export function readFont(bytes: ArrayBuffer): FontInfo {
  try {
    return read(new DataView(bytes));
  } catch (error) {
    // Offsets past the end of a cut-off file.
    if (error instanceof RangeError) throw new Error(NOT_A_FONT);
    throw error;
  }
}

function read(view: DataView): FontInfo {
  if (view.byteLength < 12 || !TYPES.has(view.getUint32(0))) throw new Error(NOT_A_FONT);
  const tables = new Map<string, number>();
  for (let i = 0; i < view.getUint16(4); i += 1) {
    const at = 12 + i * 16;
    tables.set(tag(view, at), view.getUint32(at + 8));
  }
  const names = tables.get('name');
  const family = names === undefined ? null : familyName(view, names);
  if (!family) throw new Error('It has no name inside.');

  const os2 = tables.get('OS/2');
  const own = clampWeight(os2 === undefined ? 400 : view.getUint16(os2 + 4));
  const italic = os2 !== undefined && (view.getUint16(os2 + 62) & 1) === 1;
  const fvar = tables.get('fvar');
  const range = fvar === undefined ? null : weightAxis(view, fvar);
  return { family, weight: range ?? [own, own], italic };
}

const tag = (view: DataView, at: number) =>
  String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(at + i)));

const clampWeight = (weight: number) => Math.min(1000, Math.max(1, Math.round(weight))) || 400;

/** The family all its weights share (name 16), else the plain one (1). */
function familyName(view: DataView, table: number): string | null {
  const strings = table + view.getUint16(table + 4);
  let best: { rank: number; text: string } | null = null;
  for (let i = 0; i < view.getUint16(table + 2); i += 1) {
    const at = table + 6 + i * 12;
    const platform = view.getUint16(at);
    const id = view.getUint16(at + 6);
    if (id !== 1 && id !== 16) continue;
    const english = platform === 3 ? view.getUint16(at + 4) === 0x409 : platform === 1;
    const rank = (id === 16 ? 4 : 0) + (english ? 2 : 0) + (platform === 3 ? 1 : 0);
    if (best && best.rank >= rank) continue;
    const length = view.getUint16(at + 8);
    const start = strings + view.getUint16(at + 10);
    let text = '';
    // Windows and Unicode names are UTF-16; the old Mac ones single bytes.
    if (platform === 1) {
      for (let b = 0; b < length; b += 1) text += String.fromCharCode(view.getUint8(start + b));
    } else {
      for (let b = 0; b + 1 < length; b += 2)
        text += String.fromCharCode(view.getUint16(start + b));
    }
    if (text.trim()) best = { rank, text: text.trim() };
  }
  return best?.text ?? null;
}

/** A variable font's weight axis (`wght`), if it has one. */
function weightAxis(view: DataView, table: number): [number, number] | null {
  const axes = table + view.getUint16(table + 4);
  const size = view.getUint16(table + 10);
  for (let i = 0; i < view.getUint16(table + 8); i += 1) {
    const at = axes + i * size;
    if (tag(view, at) !== 'wght') continue;
    // 16.16 fixed point: minimum, default, maximum.
    return [
      clampWeight(view.getInt32(at + 4) / 65536),
      clampWeight(view.getInt32(at + 12) / 65536),
    ];
  }
  return null;
}

/** A family with one more file; it takes the place of one that draws the
 *  same weight and style. */
export function withFile(font: CustomFont, file: FontFile): CustomFont {
  const same = (other: FontFile) =>
    other.hash === file.hash ||
    (other.italic === file.italic &&
      other.weight[0] === file.weight[0] &&
      other.weight[1] === file.weight[1]);
  return { ...font, files: [...font.files.filter((other) => !same(other)), file] };
}
