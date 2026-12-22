import { ColorMatrixFilter, type Container, Rectangle, Sprite, Texture } from 'pixi.js';
import type { NodeRenderer, RenderFrame } from './NodeRenderer';
import type { BoardNode } from './types';

export class SpriteRenderer implements NodeRenderer {
  private sprite: Sprite | null = null;
  /** The box behind a contained texture (made when first needed). */
  private backdrop: Sprite | null = null;
  private parent: Container | null = null;
  private grayscale = false;
  /** Cropped view of the current texture (§5B Crop), rebuilt on change. */
  private cropped: { base: Texture; key: string; texture: Texture } | null = null;

  mount(parent: Container): void {
    const sprite = new Sprite();
    sprite.anchor.set(0.5);
    sprite.eventMode = 'static';
    // §5: hover over an unselected item body = grab (open hand / four-way
    // move icon), not the default pointer arrow.
    sprite.cursor = 'grab';
    parent.addChild(sprite);
    this.sprite = sprite;
    this.parent = parent;
  }

  sync(node: BoardNode, frame: RenderFrame): void {
    const sprite = this.sprite;
    if (!sprite) return;
    if (frame.texture) sprite.texture = this.croppedTexture(frame.texture, node.crop);
    sprite.position.set(node.x + node.width / 2, node.y + node.height / 2);
    const shown = frame.fit === 'contain' ? contain(sprite.texture, node) : null;
    sprite.width = shown?.width ?? node.width;
    sprite.height = shown?.height ?? node.height;
    this.syncBackdrop(node, shown !== null && !frame.hidden, frame.backdrop ?? 0x000000);
    // §3 FLIP: mirror about the node's own center (anchor is 0.5).
    sprite.scale.x = Math.abs(sprite.scale.x) * (node.flipX ? -1 : 1);
    sprite.scale.y = Math.abs(sprite.scale.y) * (node.flipY ? -1 : 1);
    sprite.rotation = (node.rotation * Math.PI) / 180;
    sprite.zIndex = node.zIndex;
    sprite.alpha = node.opacity;
    sprite.visible = !frame.hidden;
    this.applyGrayscale(frame.grayscale ?? false);
  }

  setGrayscale(enabled: boolean): void {
    this.applyGrayscale(enabled);
  }

  currentImage(): CanvasImageSource | null {
    const resource = this.sprite?.texture.source.resource as unknown;
    return resource instanceof ImageBitmap ||
      resource instanceof HTMLCanvasElement ||
      resource instanceof HTMLImageElement ||
      resource instanceof HTMLVideoElement ||
      (typeof OffscreenCanvas !== 'undefined' && resource instanceof OffscreenCanvas)
      ? (resource as CanvasImageSource)
      : null;
  }

  paintedBounds(): { x: number; y: number; width: number; height: number } | null {
    if (!this.sprite) return null;
    // Contained: the node paints its whole box (the backdrop's).
    if (this.backdrop?.visible) {
      const bounds = this.backdrop.getBounds();
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    }
    // A hidden node (drawn by DOM meanwhile) still reports where it sits.
    const visible = this.sprite.visible;
    this.sprite.visible = true;
    const bounds = this.sprite.getBounds();
    this.sprite.visible = visible;
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }

  /** A sub-texture showing only the node's crop of `base` (same GPU source,
   *  different frame); the base itself when uncropped. */
  private croppedTexture(base: Texture, crop: BoardNode['crop']): Texture {
    if (crop.x <= 0 && crop.y <= 0 && crop.w >= 1 && crop.h >= 1) return base;
    const key = `${crop.x},${crop.y},${crop.w},${crop.h}`;
    if (this.cropped?.base === base && this.cropped.key === key) return this.cropped.texture;
    this.cropped?.texture.destroy(false);
    const { frame } = base;
    const texture = new Texture({
      source: base.source,
      frame: new Rectangle(
        frame.x + crop.x * frame.width,
        frame.y + crop.y * frame.height,
        Math.max(1, crop.w * frame.width),
        Math.max(1, crop.h * frame.height),
      ),
    });
    this.cropped = { base, key, texture };
    return texture;
  }

  /** The box behind a contained texture (black, or the frame's colour):
   *  the node's whole box, just under it in the shared z order, grabbed
   *  like the node itself. */
  private syncBackdrop(node: BoardNode, shown: boolean, color: number): void {
    if (!shown) {
      if (this.backdrop) this.backdrop.visible = false;
      return;
    }
    if (!this.backdrop && this.parent) {
      const backdrop = new Sprite(Texture.WHITE);
      backdrop.anchor.set(0.5);
      backdrop.eventMode = 'static';
      backdrop.cursor = 'grab';
      this.parent.addChild(backdrop);
      this.backdrop = backdrop;
    }
    const backdrop = this.backdrop;
    if (!backdrop) return;
    backdrop.visible = true;
    backdrop.tint = color;
    backdrop.position.set(node.x + node.width / 2, node.y + node.height / 2);
    backdrop.width = node.width;
    backdrop.height = node.height;
    backdrop.rotation = (node.rotation * Math.PI) / 180;
    // Under the node's own picture, above whatever is below the node.
    backdrop.zIndex = node.zIndex - 0.5;
    backdrop.alpha = node.opacity;
  }

  destroy(): void {
    this.backdrop?.destroy();
    this.backdrop = null;
    this.parent = null;
    this.cropped?.texture.destroy(false);
    this.cropped = null;
    this.sprite?.destroy();
    this.sprite = null;
  }

  private applyGrayscale(enabled: boolean): void {
    if (enabled === this.grayscale) return;
    this.grayscale = enabled;
    const sprite = this.sprite;
    if (!sprite) return;
    if (enabled) {
      const filter = new ColorMatrixFilter();
      filter.grayscale(1, false);
      sprite.filters = [filter];
    } else {
      sprite.filters = [];
    }
  }
}

/** The size `texture` shows at inside the node's box, its own proportions
 *  kept; `null` when they match the box already (nothing to letterbox). */
function contain(texture: Texture, node: BoardNode): { width: number; height: number } | null {
  const { width, height } = texture.frame;
  if (width <= 0 || height <= 0 || node.width <= 0 || node.height <= 0) return null;
  const aspect = width / height;
  const box = node.width / node.height;
  if (Math.abs(aspect / box - 1) < 0.005) return null;
  return aspect > box
    ? { width: node.width, height: node.width / aspect }
    : { width: node.height * aspect, height: node.height };
}
