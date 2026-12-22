import type { Container, Texture } from 'pixi.js';
import type { StrokeFrame } from './StrokeRenderer';
import type { BoardNode } from './types';

export type RenderFrame = {
  texture?: Texture;
  /** `contain`: the texture keeps its own proportions inside the node's
   *  box, on black (a video's poster) or on `backdrop` (a PDF's page, on
   *  paper); otherwise it fills the box. */
  fit?: 'contain';
  /** The colour around a contained texture (default black). */
  backdrop?: number;
  grayscale?: boolean;
  /** Hidden while a DOM surface stands in for it (the note being edited). */
  hidden?: boolean;
  /** Drawn lines: their joints where their joined nodes put them. */
  stroke?: StrokeFrame;
};

export interface NodeRenderer {
  mount(parent: Container): void;
  sync(node: BoardNode, frame: RenderFrame): void;
  /** Board-wide grayscale toggle, applied to already-mounted renderers. */
  setGrayscale(enabled: boolean): void;
  /** What the node shows right now (its texture's image), if anything. */
  currentImage?(): CanvasImageSource | null;
  /** Painted axis-aligned bounds in canvas-local px (test/debug hook). */
  paintedBounds(): { x: number; y: number; width: number; height: number } | null;
  destroy(): void;
}
