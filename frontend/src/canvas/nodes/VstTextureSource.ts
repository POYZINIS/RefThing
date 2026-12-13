import { Texture } from 'pixi.js';
import type { VstPicture } from '@/vst/frames';
import {
  PORT_INSET,
  PORT_RADIUS,
  VST_CARD,
  type VstFace,
  type VstPorts,
  type VstTone,
  vstFace,
} from '@/vst/items';
import {
  CARD_ACCENT,
  CARD_BG,
  CARD_BORDER,
  CARD_MUTED,
  CARD_TEXT,
  fitLine,
  measureText,
} from './CardTextureSource';
import { NOTE_FONT_FAMILY } from './noteText';
import type { TextureSource } from './TextureSource';
import type { SpriteNode } from './types';

const MAX_TEXTURE_PX = 4096;
/** The card's corner radius, in card px (the outline follows it). */
export const VST_CARD_RADIUS = 8;
const NAME_PX = 13;
const DETAIL_PX = 11;
// Status marks. Board content, so fixed in both themes like the card's face.
const TONE: Record<VstTone, string> = { on: '#7fd4a0', idle: CARD_MUTED, off: '#e8a56a' };
/** Behind a plugin's editor until its first picture arrives. */
const BODY_BG = '#171b23';

const font = (px: number, weight = 400) => `${weight} ${px}px ${NOTE_FONT_FAMILY}`;

/** What a plugin card shows beyond its item: decided by the canvas from the
 *  board's cables and what the plugin host last said. */
export type VstCardView = {
  ports: VstPorts;
  /** The line under the name ("Loaded", "Not installed here", …). */
  line: { text: string; tone: VstTone };
  /** Where its sound goes: the audio device, another plugin, or nowhere. */
  output: 'device' | 'cabled' | 'open';
  /** Something is cabled into it. */
  fed: boolean;
};

const UNKNOWN: VstCardView = {
  ports: { input: false, output: false },
  line: { text: '', tone: 'idle' },
  output: 'open',
  fed: false,
};

type Entry = { key: string; canvas: HTMLCanvasElement; texture: Texture };

/**
 * Paints plugin nodes. A plugin whose editor size isn't known yet is a card:
 * its name, what became of it, and its ports — an input on the left end, an
 * output on the right (vst/items.ts places them; presses and cables use the
 * same geometry). Once the plugin host has shown the editor, the node is a
 * header strip (the same name, status and ports) over the editor itself:
 * the latest picture the host took of it (vst/frames.ts). The plugin draws
 * that picture's every pixel; nothing of its controls is painted here.
 *
 * The face is laid out in card px (vst/items.ts `vstFace`) and scaled to the
 * node, so a node of any size or zoom of arrival looks the same.
 */
export class VstTextureSource implements TextureSource {
  private readonly entries = new Map<string, Entry>();

  /**
   * `level` is a texture scale (as for cards and notes); `needed` the exact
   * one the screen asks for right now (zoom × device pixel ratio). A picture
   * that has that many pixels is drawn one to one — the editor as the
   * plugin drew it, not a resampling of it.
   */
  texture(
    node: SpriteNode,
    level: string,
    view: VstCardView = UNKNOWN,
    picture?: VstPicture,
    needed = 0,
  ): Texture {
    const face = vstFace(node.vst?.view);
    const unit = node.width / face.width;
    const image = face.body ? (picture?.image ?? null) : null;
    const requested = Number.parseFloat(level) || 1;
    const pictured = image && face.body ? image.width / (face.body.width * unit) : 0;
    const scale = Math.min(
      pictured > 0 && pictured >= needed * 0.98 ? pictured : Math.max(pictured, requested),
      MAX_TEXTURE_PX / Math.max(1, node.width),
      MAX_TEXTURE_PX / Math.max(1, node.height),
    );
    const width = Math.max(1, Math.round(node.width * scale));
    const height = Math.max(1, Math.round(node.height * scale));
    const key = [
      width,
      height,
      face.width,
      face.height,
      node.label,
      node.detail,
      view.ports.input,
      view.ports.output,
      view.line.text,
      view.line.tone,
      view.output,
      view.fed,
      picture?.revision ?? -1,
      picture?.windowed ?? false,
    ].join('|');
    const existing = this.entries.get(node.id);
    if (existing?.key === key) return existing.texture;
    const windowed = picture?.windowed ?? false;
    if (existing && existing.canvas.width === width && existing.canvas.height === height) {
      // The same size (the next picture of the same editor): repainted in
      // place, so a plugin that animates costs no new texture a frame.
      paintPlugin(existing.canvas, node, face, view, image, windowed);
      existing.texture.source.update();
      existing.key = key;
      return existing.texture;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    paintPlugin(canvas, node, face, view, image, windowed);
    const texture = Texture.from(canvas);
    existing?.texture.destroy(true);
    this.entries.set(node.id, { key, canvas, texture });
    return texture;
  }

  /** Drop textures for cards no longer mounted. */
  retain(ids: ReadonlySet<string>): void {
    for (const [id, entry] of this.entries) {
      if (ids.has(id)) continue;
      entry.texture.destroy(true);
      this.entries.delete(id);
    }
  }

  tick(): boolean {
    return false;
  }

  dispose(): void {
    this.retain(new Set());
  }
}

function paintPlugin(
  canvas: HTMLCanvasElement,
  node: SpriteNode,
  face: VstFace,
  view: VstCardView,
  image: ImageBitmap | null,
  windowed: boolean,
): void {
  const context = canvas.getContext('2d');
  if (!context) return;
  // Card px: the node is always face.width of them across.
  const perCard = canvas.width / face.width;
  context.setTransform(perCard, 0, 0, canvas.height / face.height, 0, 0);
  context.clearRect(0, 0, face.width, face.height);
  const { width, height } = face;
  // Over an editor the bottom corners are square, as the editor's are.
  const corners = face.body ? [VST_CARD_RADIUS, VST_CARD_RADIUS, 0, 0] : VST_CARD_RADIUS;

  context.beginPath();
  context.roundRect(0.5, 0.5, width - 1, height - 1, corners);
  context.fillStyle = CARD_BG;
  context.fill();
  context.lineWidth = 1;
  context.strokeStyle = CARD_BORDER;
  context.stroke();
  context.save();
  context.beginPath();
  context.roundRect(0.5, 0.5, width - 1, height - 1, corners);
  context.clip();

  if (face.body) {
    paintHeader(context, node, face, view);
    paintBody(context, face.body, view, image, windowed);
  } else {
    paintCard(context, node, view);
  }
  context.restore();
}

function paintPort(context: CanvasRenderingContext2D, x: number, y: number, filled: boolean): void {
  context.beginPath();
  context.arc(x, y, PORT_RADIUS, 0, Math.PI * 2);
  context.fillStyle = filled ? CARD_ACCENT : CARD_BG;
  context.fill();
  context.lineWidth = 1.5;
  context.strokeStyle = filled ? CARD_ACCENT : CARD_MUTED;
  context.stroke();
}

/** The ports at either end of a strip `height` tall, and the room between
 *  them for text (a side with no port gives its room to the text). */
function paintEnds(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  view: VstCardView,
): { left: number; right: number } {
  const middle = height / 2;
  if (view.ports.input) paintPort(context, PORT_INSET, middle, view.fed);
  if (view.ports.output) paintPort(context, width - PORT_INSET, middle, view.output !== 'open');
  const gutter = PORT_INSET + PORT_RADIUS + 9;
  const left = view.ports.input ? gutter : 14;
  let right = width - (view.ports.output ? gutter : 14);
  if (view.output === 'device') {
    // The end of a chain: a speaker beside the output it plays from.
    right -= 18;
    paintSpeaker(context, right + 3, middle);
  }
  return { left, right };
}

/** The card alone: name, maker and kind, status — three lines. */
function paintCard(context: CanvasRenderingContext2D, node: SpriteNode, view: VstCardView): void {
  const { left, right } = paintEnds(context, VST_CARD.width, VST_CARD.height, view);
  const room = Math.max(1, right - left);
  context.textBaseline = 'top';
  context.textAlign = 'left';
  context.font = font(NAME_PX, 600);
  context.fillStyle = CARD_TEXT;
  context.fillText(fitLine(node.label, font(NAME_PX, 600), room), left, 15);
  if (node.detail) {
    context.font = font(DETAIL_PX);
    context.fillStyle = CARD_MUTED;
    context.fillText(fitLine(node.detail, font(DETAIL_PX), room), left, 35);
  }
  if (view.line.text) {
    const tone = TONE[view.line.tone];
    context.beginPath();
    context.arc(left + 3, 61.5, 3, 0, Math.PI * 2);
    context.fillStyle = tone;
    context.fill();
    context.font = font(DETAIL_PX);
    context.fillStyle = view.line.tone === 'idle' ? CARD_MUTED : tone;
    context.fillText(
      fitLine(view.line.text, font(DETAIL_PX), Math.max(1, room - 12)),
      left + 12,
      55,
    );
  }
}

/** The strip over an editor: the name on the left, the status on the right. */
function paintHeader(
  context: CanvasRenderingContext2D,
  node: SpriteNode,
  face: VstFace,
  view: VstCardView,
): void {
  const { left, right } = paintEnds(context, face.width, face.header, view);
  const room = Math.max(1, right - left);
  const middle = face.header / 2 + 0.5;
  context.textBaseline = 'middle';
  let nameRoom = room;
  if (view.line.text) {
    // The status keeps at most half the strip; the name has the rest.
    const tone = TONE[view.line.tone];
    const line = fitLine(view.line.text, font(DETAIL_PX), Math.max(1, room / 2 - 12));
    const lineWidth = measureText(line, font(DETAIL_PX));
    context.textAlign = 'right';
    context.font = font(DETAIL_PX);
    context.fillStyle = view.line.tone === 'idle' ? CARD_MUTED : tone;
    context.fillText(line, right, middle);
    context.beginPath();
    context.arc(right - lineWidth - 8, face.header / 2, 3, 0, Math.PI * 2);
    context.fillStyle = tone;
    context.fill();
    nameRoom = Math.max(1, room - lineWidth - 26);
  }
  context.textAlign = 'left';
  context.font = font(NAME_PX, 600);
  context.fillStyle = CARD_TEXT;
  context.fillText(fitLine(node.label, font(NAME_PX, 600), nameRoom), left, middle);
}

/** The editor: the plugin's own picture of it, or what stands in until one
 *  is there. */
function paintBody(
  context: CanvasRenderingContext2D,
  body: NonNullable<VstFace['body']>,
  view: VstCardView,
  image: ImageBitmap | null,
  windowed: boolean,
): void {
  context.fillStyle = BODY_BG;
  context.fillRect(0, body.y, body.x * 2 + body.width, body.height);
  let note = '';
  if (image) {
    context.imageSmoothingQuality = 'high';
    context.globalAlpha = windowed ? 0.3 : 1;
    context.drawImage(image, body.x, body.y, body.width, body.height);
    context.globalAlpha = 1;
    if (windowed) note = 'Open in its own window';
  } else {
    note = windowed
      ? 'Open in its own window'
      : view.line.tone === 'on'
        ? 'Opening…'
        : view.line.text;
  }
  if (!note) return;
  const size = Math.max(12, Math.min(22, body.width / 28));
  context.textBaseline = 'middle';
  context.textAlign = 'center';
  context.font = font(size, 500);
  context.fillStyle = CARD_MUTED;
  context.fillText(
    fitLine(note, font(size, 500), Math.max(1, body.width - 32)),
    body.x + body.width / 2,
    body.y + body.height / 2,
  );
}

/** A small speaker, its left edge at `x`, centred on `y`. */
function paintSpeaker(context: CanvasRenderingContext2D, x: number, y: number): void {
  context.beginPath();
  context.moveTo(x, y - 2.5);
  context.lineTo(x + 3, y - 2.5);
  context.lineTo(x + 7, y - 6);
  context.lineTo(x + 7, y + 6);
  context.lineTo(x + 3, y + 2.5);
  context.lineTo(x, y + 2.5);
  context.closePath();
  context.fillStyle = CARD_ACCENT;
  context.fill();
  context.beginPath();
  context.arc(x + 7, y, 4.5, -Math.PI / 3.2, Math.PI / 3.2);
  context.lineWidth = 1.5;
  context.lineCap = 'round';
  context.strokeStyle = CARD_ACCENT;
  context.stroke();
}
