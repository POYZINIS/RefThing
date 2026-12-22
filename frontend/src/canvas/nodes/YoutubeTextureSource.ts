import { Texture } from 'pixi.js';
import { blobUrl } from '@/api/client';
import { clipLabel } from '@/media/youtube';
import { CARD_BG, CARD_MUTED, CARD_TEXT, fitLine, measureText } from './CardTextureSource';
import { NOTE_FONT_FAMILY } from './noteText';
import type { TextureSource } from './TextureSource';
import type { SpriteNode } from './types';

/** The face's long edge, px (a thumbnail is at most 1280 across). */
const FACE_PX = 960;

const font = (px: number, weight = 400) => `${weight} ${Math.round(px)}px ${NOTE_FONT_FAMILY}`;

type Face = { key: string; texture: Texture };

/**
 * A YouTube item's face, painted: its thumbnail (the item's blob, fetched
 * as it is — it has no pyramid), a play badge, the title along the top and
 * the clip's times in the corner. While there is no thumbnail (none could
 * be fetched, or it's still loading) the same face on the card colour. A
 * portrait item (a Short) gets a portrait face, the thumbnail cut to fill.
 */
export class YoutubeTextureSource implements TextureSource {
  private readonly thumbs = new Map<string, ImageBitmap | null>();
  private readonly loading = new Set<string>();
  private readonly faces = new Map<string, Face>();

  constructor(private readonly onChange: () => void) {}

  texture(node: SpriteNode): Texture {
    const thumb = node.blobHash ? this.thumb(node.blobHash) : null;
    const portrait = node.height > node.width * 1.25;
    const clip = node.youtube;
    const label = clip ? clipLabel(clip) : null;
    const key = [node.blobHash, thumb ? 'thumb' : 'bare', portrait, node.label, label].join('|');
    const existing = this.faces.get(node.id);
    if (existing?.key === key) return existing.texture;
    existing?.texture.destroy(true);
    const texture = Texture.from(paintFace(thumb, portrait, node.label, label));
    this.faces.set(node.id, { key, texture });
    return texture;
  }

  /** Free the faces of items no longer drawn. */
  retain(ids: ReadonlySet<string>): void {
    for (const [id, face] of this.faces) {
      if (ids.has(id)) continue;
      face.texture.destroy(true);
      this.faces.delete(id);
    }
  }

  tick(): boolean {
    return false;
  }

  dispose(): void {
    this.retain(new Set());
    for (const bitmap of this.thumbs.values()) bitmap?.close();
    this.thumbs.clear();
  }

  private thumb(hash: string): ImageBitmap | null {
    if (this.thumbs.has(hash)) return this.thumbs.get(hash) ?? null;
    if (!this.loading.has(hash)) {
      this.loading.add(hash);
      fetch(blobUrl(hash, 'full'), { credentials: 'same-origin' })
        .then((response) => (response.ok ? response.blob() : Promise.reject(response.status)))
        .then((blob) => createImageBitmap(blob))
        .then(
          (bitmap) => this.thumbs.set(hash, bitmap),
          () => this.thumbs.set(hash, null),
        )
        .finally(() => {
          this.loading.delete(hash);
          this.onChange();
        });
    }
    return null;
  }
}

function paintFace(
  thumb: ImageBitmap | null,
  portrait: boolean,
  title: string,
  clip: string | null,
): HTMLCanvasElement {
  const width = portrait ? Math.round((FACE_PX * 9) / 16) : FACE_PX;
  const height = portrait ? FACE_PX : Math.round((FACE_PX * 9) / 16);
  const unit = Math.min(width, height) / 540;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return canvas;

  if (thumb) {
    // Cover: the thumbnail fills the face, cut to its shape.
    const scale = Math.max(width / thumb.width, height / thumb.height);
    const w = thumb.width * scale;
    const h = thumb.height * scale;
    context.drawImage(thumb, (width - w) / 2, (height - h) / 2, w, h);
  } else {
    context.fillStyle = CARD_BG;
    context.fillRect(0, 0, width, height);
  }

  // The title along the top, on a shade.
  const pad = 22 * unit;
  const titlePx = 26 * unit;
  const shade = context.createLinearGradient(0, 0, 0, titlePx * 3.4);
  shade.addColorStop(0, 'rgba(0, 0, 0, 0.62)');
  shade.addColorStop(1, 'rgba(0, 0, 0, 0)');
  context.fillStyle = shade;
  context.fillRect(0, 0, width, titlePx * 3.4);
  context.font = font(titlePx, 600);
  context.fillStyle = CARD_TEXT;
  context.textBaseline = 'top';
  context.fillText(fitLine(title, font(titlePx, 600), width - pad * 2), pad, pad);
  if (!thumb) {
    context.font = font(18 * unit);
    context.fillStyle = CARD_MUTED;
    context.fillText('YouTube', pad, pad + titlePx * 1.35);
  }

  // The play badge.
  const badgeW = 96 * unit;
  const badgeH = 66 * unit;
  const cx = width / 2;
  const cy = height / 2;
  context.fillStyle = 'rgba(12, 14, 18, 0.72)';
  context.beginPath();
  context.roundRect(cx - badgeW / 2, cy - badgeH / 2, badgeW, badgeH, 16 * unit);
  context.fill();
  context.fillStyle = '#ffffff';
  context.beginPath();
  const t = 15 * unit;
  context.moveTo(cx - t * 0.8, cy - t);
  context.lineTo(cx + t * 1.1, cy);
  context.lineTo(cx - t * 0.8, cy + t);
  context.closePath();
  context.fill();

  // The clip's times, bottom right.
  if (clip) {
    const clipPx = 20 * unit;
    context.font = font(clipPx, 600);
    const text = fitLine(clip, font(clipPx, 600), width - pad * 2);
    const textWidth = measureText(text, font(clipPx, 600));
    const boxW = textWidth + 18 * unit;
    const boxH = clipPx * 1.55;
    const x = width - pad - boxW;
    const y = height - pad - boxH;
    context.fillStyle = 'rgba(0, 0, 0, 0.78)';
    context.beginPath();
    context.roundRect(x, y, boxW, boxH, 6 * unit);
    context.fill();
    context.fillStyle = '#ffffff';
    context.textBaseline = 'middle';
    context.fillText(text, x + 9 * unit, y + boxH / 2);
  }
  return canvas;
}
