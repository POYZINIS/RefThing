import { clearCache, layoutWithLines, prepareWithSegments } from '@chenglou/pretext';
import {
  layoutNextRichInlineLineRange,
  materializeRichInlineLineRange,
  prepareRichInline,
  type RichInlineItem,
} from '@chenglou/pretext/rich-inline';
import { type Block, parseMarkdown, type Span } from './markdown';

/**
 * Note text — the ONE text path (interaction conventions §4 RULE 7): pretext
 * lays out every line the canvas paints (rich-inline for markdown runs) and
 * sizes the editor.
 *
 * A note's look is its STYLE (content_json.style: font, size, weight, italic
 * or slant, line and letter spacing, alignment, text colour, markdown on/off)
 * plus its fill (bg_color). The
 * painted note renders markdown; the editor shows the raw text in the same
 * font. Layout works in note units — world px ÷ the note's text `scale`
 * (imported PureRef labels are drawn several times larger); resizing reflows
 * the text and never changes its size.
 */

// ------------------------------------------------------------- metrics --

export const NOTE_FONT_PX = 15;
export const NOTE_LINE_HEIGHT_PX = 21;
export const NOTE_PADDING_PX = 12;
export const NOTE_BORDER_PX = 1;
/** Border + padding: where text starts inside the note (the editor is
 *  border-box, so its border eats into the same inset). */
export const NOTE_TEXT_INSET_PX = NOTE_PADDING_PX + NOTE_BORDER_PX;
/** §4 RULE 6: notes auto-grow to fit their text up to this height, then the
 *  editor scrolls internally. */
export const NOTE_MAX_HEIGHT_PX = 1200;
/** A named font stack (pretext caveat: never `system-ui`), shared with CSS. */
export const NOTE_FONT_FAMILY = '"Segoe UI", "Helvetica Neue", Arial, sans-serif';

export type NoteFontId = 'sans' | 'serif' | 'mono' | 'hand';
export const NOTE_FONTS: Record<NoteFontId, { label: string; family: string }> = {
  sans: { label: 'Sans', family: NOTE_FONT_FAMILY },
  serif: { label: 'Serif', family: 'Georgia, "Times New Roman", serif' },
  mono: { label: 'Mono', family: '"Cascadia Mono", Consolas, "Courier New", monospace' },
  hand: { label: 'Hand', family: '"Segoe Print", "Bradley Hand", "Comic Sans MS", cursive' },
};
const MONO_FAMILY = NOTE_FONTS.mono.family;

/** One file of an added font: the weights it draws, upright or italic. */
export type FontFile = { hash: string; weight: [number, number]; italic: boolean };
/** A font the user added (fonts/library.ts): its files are blobs, named by
 *  each note that uses it so they travel with the board. */
export type CustomFont = { family: string; files: FontFile[] };
export type NoteFont = NoteFontId | CustomFont;

/** The CSS family an added font is loaded under (never an installed one). */
export const customFontCss = (family: string) => `RefThing ${family}`;

/** The CSS font stack of a note's font. */
export const fontFamily = (font: NoteFont): string =>
  typeof font === 'string'
    ? NOTE_FONTS[font].family
    : `"${customFontCss(font.family)}", ${NOTE_FONT_FAMILY}`;

export const sameFont = (a: NoteFont, b: NoteFont): boolean =>
  typeof a === 'string' || typeof b === 'string' ? a === b : a.family === b.family;

/** An added font as stored, validated; null when it isn't one. */
export function customFont(raw: unknown): CustomFont | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { family, files } = raw as { family?: unknown; files?: unknown };
  if (typeof family !== 'string' || !Array.isArray(files)) return null;
  // The name goes into a quoted CSS string.
  const name = family
    .replace(/["\\\p{Cc}]/gu, '')
    .trim()
    .slice(0, 100);
  const valid = files.flatMap((file: Partial<FontFile> | null): FontFile[] => {
    const weight = file?.weight;
    if (typeof file?.hash !== 'string' || !/^[0-9a-f]{64}$/.test(file.hash)) return [];
    if (!Array.isArray(weight) || weight.length !== 2) return [];
    if (!weight.every((w) => typeof w === 'number' && w >= 1 && w <= 1000)) return [];
    return [{ hash: file.hash, weight: [weight[0], weight[1]], italic: file.italic === true }];
  });
  return name && valid.length > 0 ? { family: name, files: valid } : null;
}

/** What the sliders reach. */
export const NOTE_LIMITS = {
  /** Text size, note units. */
  size: [8, 200],
  /** Degrees the letters lean. */
  slant: [0, 30],
  /** Line height ÷ text size. */
  leading: [0.8, 3],
  /** Space added between letters ÷ text size. */
  spacing: [-0.1, 0.5],
} as const;

export type NoteAlign = 'left' | 'center' | 'right';

export type NoteStyle = {
  font: NoteFont;
  /** Text size in note units (px at scale 1). */
  size: number;
  /** CSS font weight, 1–1000; the font draws the nearest it has. */
  weight: number;
  /** The font's own italic. */
  italic: boolean;
  /** Degrees the letters lean, in any font (instead of `italic`). */
  slant: number;
  /** Line height ÷ text size. */
  leading: number;
  /** Space added between letters ÷ text size. */
  spacing: number;
  align: NoteAlign;
  /** Text colour; null = automatic (contrast with the fill, else the theme). */
  color: string | null;
  /** Render markdown (default) or show the text as typed. */
  markdown: boolean;
};

export const DEFAULT_NOTE_STYLE: NoteStyle = {
  font: 'sans',
  size: NOTE_FONT_PX,
  weight: 400,
  italic: false,
  slant: 0,
  leading: NOTE_LINE_HEIGHT_PX / NOTE_FONT_PX,
  spacing: 0,
  align: 'left',
  color: null,
  markdown: true,
};

export const BOLD = 700;
export const isBold = (style: NoteStyle) => style.weight >= 600;

export const lineHeightFor = (px: number, leading = DEFAULT_NOTE_STYLE.leading) => px * leading;

export function fontString(
  family: string,
  px: number,
  { weight = 400, italic = false }: { weight?: number; italic?: boolean } = {},
): string {
  return `${italic ? 'italic ' : ''}${weight} ${px}px ${family}`;
}

// --------------------------------------------------------------- content --

const isHex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

/** A note's style from its content, every field validated. */
export function noteStyle(content: unknown): NoteStyle {
  const raw =
    typeof content === 'object' && content !== null && 'style' in content
      ? (content as { style?: unknown }).style
      : null;
  if (typeof raw !== 'object' || raw === null) return DEFAULT_NOTE_STYLE;
  const s = raw as Record<string, unknown>;
  const number = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === 'number' && value >= min && value <= max ? value : fallback;
  const base = DEFAULT_NOTE_STYLE;
  return {
    font:
      typeof s.font === 'string' && Object.hasOwn(NOTE_FONTS, s.font)
        ? (s.font as NoteFontId)
        : (customFont(s.font) ?? base.font),
    size: number(s.size, 6, NOTE_LIMITS.size[1], base.size),
    // Notes from before weights say only `bold`.
    weight: number(s.weight, 1, 1000, s.bold === true ? BOLD : base.weight),
    italic: s.italic === true,
    slant: number(s.slant, ...NOTE_LIMITS.slant, base.slant),
    leading: number(s.leading, ...NOTE_LIMITS.leading, base.leading),
    spacing: number(s.spacing, ...NOTE_LIMITS.spacing, base.spacing),
    align: s.align === 'center' || s.align === 'right' ? s.align : 'left',
    color: isHex(s.color) ? s.color : null,
    markdown: s.markdown !== false,
  };
}

/** A style as stored: only what differs from the defaults. */
export function storedStyle(style: NoteStyle): Partial<NoteStyle> {
  const out: Partial<NoteStyle> = {};
  for (const key of Object.keys(DEFAULT_NOTE_STYLE) as (keyof NoteStyle)[]) {
    if (style[key] !== DEFAULT_NOTE_STYLE[key]) (out as Record<string, unknown>)[key] = style[key];
  }
  return out;
}

/** A note's content restyled: everything else in it stays. */
export function restyled(content: unknown, patch: Partial<NoteStyle>): Record<string, unknown> {
  const { style: _old, ...rest } = (content ?? {}) as Record<string, unknown>;
  const stored = storedStyle({ ...noteStyle(content), ...patch });
  return Object.keys(stored).length > 0 ? { ...rest, style: stored } : rest;
}

/** A note's text scale (`content_json.scale`); 1 when absent or invalid. */
export function noteScale(content: unknown): number {
  if (typeof content === 'object' && content !== null && 'scale' in content) {
    const scale = (content as { scale?: unknown }).scale;
    if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) return scale;
  }
  return 1;
}

/** Plain-text content of a note's `content_json`. */
export function noteText(content: unknown): string {
  if (typeof content === 'object' && content !== null && 'text' in content) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

// ---------------------------------------------------------------- colour --

export type NoteColors = {
  /** Fill, or null: the note blends into the board (text only). */
  fill: string | null;
  text: string;
  muted: string;
  border: string | null;
  codeFill: string;
  rule: string;
};

const INK = '#1f2622';
const PAPER = '#eef2ee';

function luminance(hex: string): number {
  const channel = (at: number) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

const withAlpha = (hex: string, alpha: number) =>
  `rgba(${Number.parseInt(hex.slice(1, 3), 16)}, ${Number.parseInt(hex.slice(3, 5), 16)}, ${Number.parseInt(hex.slice(5, 7), 16)}, ${alpha})`;

/**
 * A note's colours. With no fill the note is text only, in the colour that
 * stands out from the board — the theme flipped: light text on the dark
 * theme, dark on the light. With a fill, automatic text contrasts with it.
 * A chosen text colour always wins.
 */
export function noteColors(
  fill: string | null,
  textColor: string | null,
  theme: 'light' | 'dark',
): NoteColors {
  const solidFill = isHex(fill) ? fill : null;
  const automatic = solidFill
    ? luminance(solidFill) > 0.35
      ? INK
      : PAPER
    : theme === 'dark'
      ? PAPER
      : INK;
  const text = isHex(textColor) ? textColor : automatic;
  return {
    fill: solidFill,
    text,
    muted: withAlpha(text, 0.66),
    border: solidFill ? withAlpha(luminance(solidFill) > 0.35 ? INK : PAPER, 0.14) : null,
    codeFill: withAlpha(text, 0.1),
    rule: withAlpha(text, 0.28),
  };
}

/** The theme notes are drawn for (the chrome's resolved theme). */
export function currentTheme(): 'light' | 'dark' {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
    ? 'dark'
    : 'light';
}

// ------------------------------------------------------- editor (raw) --

let generation = 0;
/** Which fonts text was last measured with: part of any key to drawn text. */
export const fontGeneration = () => generation;
/** A font arrived: everything measured without it is out of date. */
export function fontsChanged(): void {
  generation += 1;
  clearCache();
  rawCache.clear();
  docCache.clear();
}

export type NoteLayout = { lines: string[]; contentHeight: number };

const rawCache = new Map<string, NoteLayout>();

/** The raw text as the editor shows it (the note's font, pre-wrap): lines
 *  + the height it needs, in world px. */
export function layoutNoteText(
  text: string,
  width: number,
  scale = 1,
  style: NoteStyle = DEFAULT_NOTE_STYLE,
): NoteLayout {
  const innerWidth = Math.max(1, width / scale - NOTE_TEXT_INSET_PX * 2);
  const font = fontString(fontFamily(style.font), style.size, style);
  const lineHeight = lineHeightFor(style.size, style.leading);
  const letterSpacing = style.size * style.spacing;
  const key = `${innerWidth}\u0000${scale}\u0000${font}\u0000${lineHeight}\u0000${letterSpacing}\u0000${text}`;
  const cached = rawCache.get(key);
  if (cached) return cached;
  const prepared = prepareWithSegments(text, font, { whiteSpace: 'pre-wrap', letterSpacing });
  const result = layoutWithLines(prepared, innerWidth, lineHeight);
  // Browsers size an empty block to one line (pretext README).
  const lineCount = Math.max(1, result.lineCount);
  const layout = {
    lines: result.lines.map((line) => line.text),
    contentHeight: (lineCount * lineHeight + NOTE_TEXT_INSET_PX * 2) * scale,
  };
  if (rawCache.size > 500) rawCache.clear();
  rawCache.set(key, layout);
  return layout;
}

// ---------------------------------------------------- painted (rich) --

/** One run of text on a painted line (note units). */
export type PaintRun = {
  x: number;
  text: string;
  font: string;
  width: number;
  muted?: boolean;
  strike?: boolean;
  underline?: boolean;
  /** Degrees the letters lean. */
  slant?: number;
  /** Space added after each letter. */
  spacing?: number;
  /** Code: drawn on a tinted chip `pad` wide on each side. */
  code?: { pad: number };
};

export type PaintLine = {
  y: number;
  height: number;
  /** Font size of the line's body text (decorations scale with it). */
  px: number;
  runs: PaintRun[];
  marker?:
    | { kind: 'bullet'; x: number }
    | { kind: 'ordered'; x: number; text: string; font: string; slant: number }
    | { kind: 'task'; x: number; checked: boolean };
  /** A quote's bar, at x. */
  quoteBar?: number;
  /** A fenced code line: tinted band across the text column. */
  codeBand?: boolean;
  /** A `---` rule across the text column. */
  rule?: boolean;
};

export type NoteDocument = {
  lines: PaintLine[];
  /** Text column in note units. */
  left: number;
  width: number;
  /** Height the note needs, world px (padding included). */
  contentHeight: number;
};

const docCache = new Map<string, NoteDocument>();

/** The note as painted: markdown (or the plain text) laid out in lines of
 *  styled runs, aligned, in note units. */
export function layoutNoteDocument(
  text: string,
  width: number,
  scale = 1,
  style: NoteStyle = DEFAULT_NOTE_STYLE,
): NoteDocument {
  const inner = Math.max(1, width / scale - NOTE_TEXT_INSET_PX * 2);
  const key = `${inner}\u0000${scale}\u0000${JSON.stringify(style)}\u0000${text}`;
  const cached = docCache.get(key);
  if (cached) return cached;
  const lines = style.markdown
    ? layoutBlocks(parseMarkdown(text), inner, style)
    : layoutPlain(text, inner, style);
  const bottom = lines.reduce((end, line) => Math.max(end, line.y + line.height), 0);
  const used = Math.max(bottom - NOTE_TEXT_INSET_PX, lineHeightFor(style.size, style.leading));
  const document = {
    lines,
    left: NOTE_TEXT_INSET_PX,
    width: inner,
    contentHeight: (used + NOTE_TEXT_INSET_PX * 2) * scale,
  };
  if (docCache.size > 500) docCache.clear();
  docCache.set(key, document);
  return document;
}

const alignOffset = (align: NoteAlign, room: number) =>
  align === 'center' ? room / 2 : align === 'right' ? room : 0;

function layoutPlain(text: string, inner: number, style: NoteStyle): PaintLine[] {
  const font = fontString(fontFamily(style.font), style.size, style);
  const lineHeight = lineHeightFor(style.size, style.leading);
  const letterSpacing = style.size * style.spacing;
  const prepared = prepareWithSegments(text, font, { whiteSpace: 'pre-wrap', letterSpacing });
  const { lines } = layoutWithLines(prepared, inner, lineHeight);
  return lines.map((line, index) => ({
    y: NOTE_TEXT_INSET_PX + index * lineHeight,
    height: lineHeight,
    px: style.size,
    runs: [
      {
        x: NOTE_TEXT_INSET_PX + alignOffset(style.align, inner - line.width),
        text: line.text,
        font,
        width: line.width,
        slant: style.slant,
        spacing: letterSpacing,
      },
    ],
  }));
}

const HEADING_SCALE = { 1: 1.6, 2: 1.3, 3: 1.12 } as const;

function layoutBlocks(blocks: Block[], inner: number, style: NoteStyle): PaintLine[] {
  const family = fontFamily(style.font);
  const base = style.size;
  // Headings and code keep their own line heights, in proportion.
  const looser = style.leading / DEFAULT_NOTE_STYLE.leading;
  const out: PaintLine[] = [];
  let y = NOTE_TEXT_INSET_PX;
  const indentStep = base * 1.3;

  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'blank') {
      y += lineHeightFor(base, style.leading) * 0.6;
      continue;
    }
    if (block.kind === 'rule') {
      const height = base;
      out.push({ y, height, px: base, runs: [], rule: true });
      y += height;
      continue;
    }
    if (block.kind === 'code') {
      const px = base * 0.9;
      const lineHeight = px * 1.45 * looser;
      const pad = base * 0.5;
      const font = fontString(MONO_FAMILY, px);
      const prepared = prepareWithSegments(block.text, font, { whiteSpace: 'pre-wrap' });
      const { lines } = layoutWithLines(prepared, Math.max(1, inner - pad * 2), lineHeight);
      y += base * 0.2;
      for (const line of lines.length > 0 ? lines : [{ text: '', width: 0 }]) {
        out.push({
          y,
          height: lineHeight,
          px,
          codeBand: true,
          runs: [{ x: NOTE_TEXT_INSET_PX + pad, text: line.text, font, width: line.width }],
        });
        y += lineHeight;
      }
      y += base * 0.2;
      continue;
    }

    const heading = block.kind === 'heading';
    const px = heading ? base * HEADING_SCALE[block.level] : base;
    const lineHeight = heading ? px * 1.3 * looser : lineHeightFor(px, style.leading);
    if (heading && index > 0) y += base * 0.3;
    const quote = block.kind === 'quote';
    const listDepth =
      block.kind === 'bullet' || block.kind === 'ordered' || block.kind === 'task'
        ? block.depth
        : null;
    const markerX = NOTE_TEXT_INSET_PX + (listDepth ?? 0) * indentStep;
    const left =
      listDepth !== null
        ? markerX + indentStep
        : quote
          ? NOTE_TEXT_INSET_PX + base * 0.9
          : NOTE_TEXT_INSET_PX;
    const room = Math.max(1, inner - (left - NOTE_TEXT_INSET_PX));

    const spans: Span[] = block.spans.length > 0 ? block.spans : [{ text: '' }];
    const items: RichInlineItem[] = spans.map((span) =>
      span.code
        ? {
            text: span.text,
            font: fontString(MONO_FAMILY, px * 0.88),
            break: 'never',
            extraWidth: px * 0.5,
          }
        : {
            text: span.text,
            font: fontString(family, px, {
              // Bold in the text stands out from a light note, and never
              // thins a heavy one.
              weight: heading || span.bold ? Math.max(BOLD, style.weight) : style.weight,
              italic: style.italic || quote || !!span.italic,
            }),
            letterSpacing: px * style.spacing,
          },
    );
    const prepared = prepareRichInline(items);
    let cursor: Parameters<typeof layoutNextRichInlineLineRange>[2];
    let first = true;
    for (;;) {
      const range = layoutNextRichInlineLineRange(prepared, room, cursor);
      if (!range) break;
      const line = materializeRichInlineLineRange(prepared, range);
      let x = left + alignOffset(style.align, room - line.width);
      const runs: PaintRun[] = [];
      for (const fragment of line.fragments) {
        x += fragment.gapBefore;
        const span = spans[fragment.itemIndex] as Span;
        const item = items[fragment.itemIndex] as RichInlineItem;
        runs.push({
          x,
          text: fragment.text,
          font: item.font,
          width: fragment.occupiedWidth,
          muted: quote,
          strike: span.strike,
          underline: span.link,
          slant: span.code ? 0 : style.slant,
          spacing: span.code ? 0 : px * style.spacing,
          code: span.code ? { pad: (item.extraWidth ?? 0) / 2 } : undefined,
        });
        x += fragment.occupiedWidth;
      }
      out.push({
        y,
        height: lineHeight,
        px,
        runs,
        quoteBar: quote ? NOTE_TEXT_INSET_PX + base * 0.15 : undefined,
        marker:
          first && block.kind === 'bullet'
            ? { kind: 'bullet', x: markerX }
            : first && block.kind === 'ordered'
              ? {
                  kind: 'ordered',
                  x: markerX,
                  text: block.marker,
                  font: fontString(family, px, style),
                  slant: style.slant,
                }
              : first && block.kind === 'task'
                ? { kind: 'task', x: markerX, checked: block.checked }
                : undefined,
      });
      y += lineHeight;
      first = false;
      cursor = range.end;
    }
    if (first) {
      // Nothing laid out (an empty item): still one line tall.
      out.push({ y, height: lineHeight, px, runs: [] });
      y += lineHeight;
    }
  }
  return out;
}

/** §4 RULE 6 auto-grow: the height a note should have after an edit (as
 *  painted). Never shrinks below the user's own height; grows to fit,
 *  capped. */
export function grownNoteHeight(
  text: string,
  width: number,
  height: number,
  scale = 1,
  style: NoteStyle = DEFAULT_NOTE_STYLE,
): number {
  const { contentHeight } = layoutNoteDocument(text, width, scale, style);
  return Math.max(height, Math.min(contentHeight, NOTE_MAX_HEIGHT_PX * scale));
}
