import { ColorMatrixFilter, type Container, Graphics } from 'pixi.js';
import {
  arrowHead,
  dashes,
  type Point,
  type StrokeClip,
  type StrokeStyle,
  trimEnd,
  visiblePath,
} from '@/draw/strokes';
import type { NodeRenderer, RenderFrame } from './NodeRenderer';
import type { BoardNode } from './types';

/** What a stroke draws this frame: its joints where its joined nodes put
 *  them (world px), the nodes its joined ends stop short of, and the
 *  colour of the board's ink. */
export type StrokeFrame = {
  joints: readonly Point[];
  style: StrokeStyle;
  ink: number;
  clip?: StrokeClip | null;
};

const toColor = (hex: string | null, ink: number): number => {
  if (!hex) return ink;
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  return match ? Number.parseInt(match[1] as string, 16) : ink;
};

/**
 * A drawn line: vector, so it is sharp at any zoom — its path through its
 * joints (a curve, or straight between them), dashed or dotted, with an
 * arrowhead at either end. Drawn in world px in the shared z order, like
 * every node; redrawn only when its joints or style change.
 */
export class StrokeRenderer implements NodeRenderer {
  private graphics: Graphics | null = null;
  private key = '';
  private grayscale = false;

  mount(parent: Container): void {
    const graphics = new Graphics();
    // Its box takes no presses: the canvas's hit test (the line itself, not
    // its box) decides what a press is on.
    graphics.eventMode = 'none';
    parent.addChild(graphics);
    this.graphics = graphics;
  }

  sync(node: BoardNode, frame: RenderFrame): void {
    const graphics = this.graphics;
    if (!graphics) return;
    graphics.zIndex = node.zIndex;
    graphics.alpha = node.opacity;
    graphics.visible = !frame.hidden;
    this.applyGrayscale(frame.grayscale ?? false);
    const stroke = frame.stroke;
    if (!stroke) return;
    const key = JSON.stringify([stroke.joints, stroke.style, stroke.ink, stroke.clip ?? null]);
    if (key === this.key) return;
    this.key = key;
    draw(graphics, stroke);
  }

  setGrayscale(enabled: boolean): void {
    this.applyGrayscale(enabled);
  }

  paintedBounds(): { x: number; y: number; width: number; height: number } | null {
    if (!this.graphics) return null;
    const bounds = this.graphics.getBounds();
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }

  destroy(): void {
    this.graphics?.destroy();
    this.graphics = null;
  }

  private applyGrayscale(enabled: boolean): void {
    if (!this.graphics || enabled === this.grayscale) return;
    this.grayscale = enabled;
    if (enabled) {
      const filter = new ColorMatrixFilter();
      filter.desaturate();
      this.graphics.filters = [filter];
    } else {
      this.graphics.filters = [];
    }
  }
}

/** Draw a stroke into `graphics` (also the canvas's preview of one being
 *  drawn). */
export function draw(graphics: Graphics, { joints, style, ink, clip }: StrokeFrame): void {
  graphics.clear();
  if (joints.length < 2) return;
  const color = toColor(style.color, ink);
  const width = style.width;
  // Stopped short of the nodes its ends are joined to: an arrow points at
  // a node, it doesn't lie over it.
  let path = visiblePath(joints, style, clip);
  const endHead = style.end === 'arrow' ? arrowHead(path, width) : null;
  const startHead = style.start === 'arrow' ? arrowHead([...path].reverse(), width) : null;
  if (endHead) path = trimEnd(path, endHead.base);
  if (startHead) path = trimEnd([...path].reverse(), startHead.base).reverse();
  const line = {
    width,
    color,
    // Dashes end square; a solid line and dots end round.
    cap: style.dash === 'dashed' ? ('butt' as const) : ('round' as const),
    join: 'round' as const,
  };
  for (const piece of dashes(path, style.dash, width)) {
    const first = piece[0];
    if (!first) continue;
    graphics.moveTo(first.x, first.y);
    for (let index = 1; index < piece.length; index += 1) {
      const point = piece[index] as Point;
      graphics.lineTo(point.x, point.y);
    }
    graphics.stroke(line);
  }
  for (const head of [endHead, startHead]) {
    if (!head) continue;
    graphics.poly([head.tip.x, head.tip.y, head.left.x, head.left.y, head.right.x, head.right.y]);
    graphics.fill({ color });
    graphics.poly([head.tip.x, head.tip.y, head.left.x, head.left.y, head.right.x, head.right.y]);
    graphics.stroke({ width: Math.max(1, width * 0.5), color, join: 'round' });
  }
}
