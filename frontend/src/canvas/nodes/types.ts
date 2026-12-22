import type { WheelState } from '@/color/items';
import type { Stroke } from '@/draw/strokes';
import type { YoutubeClip } from '@/media/youtube';
import type { PdfState } from '@/pdf/pages';
import type { ModelSettings } from './modelView';
import type { NoteStyle } from './noteText';
export type NodeKind =
  | 'image'
  | 'gif'
  | 'video'
  | 'audio'
  | 'model'
  | 'file'
  | 'palette'
  | 'colorwheel'
  | 'vst'
  | 'youtube'
  | 'pdf'
  | 'stroke'
  | 'note';

/** Kinds backed by an item + blob (everything but notes). */
export type SpriteKind = Exclude<NodeKind, 'note'>;

export type NodeCapabilities = {
  resizable: boolean;
  rotatable: boolean;
  freeTransform: boolean;
  groupable: boolean;
  editable: boolean;
  /** Alt+Shift+drag mirroring (§3 FLIP). Notes opt out: mirrored text is
   *  unreadable. */
  flippable: boolean;
};

export type WorldPoint = { x: number; y: number };

/** Axis-aligned bounding box of a (possibly rotated) node, in world coords. */
export type WorldRect = { left: number; top: number; right: number; bottom: number };

export interface BoardNode {
  readonly id: string;
  readonly kind: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Degrees clockwise. */
  rotation: number;
  /** Mirrored across the node's own vertical / horizontal axis. */
  flipX: boolean;
  flipY: boolean;
  /** 0–1. */
  opacity: number;
  /** Visible part of the source, normalized (§5B Crop). Full = 0,0,1,1. */
  crop: { x: number; y: number; w: number; h: number };
  zIndex: number;
  groupId: string | null;
  /** Member of a locked group (§6 RULE 3): no group-level transforms. */
  locked: boolean;
  readonly capabilities: NodeCapabilities;
  /** Is the point on the node? `slop`: world px of give (a thin line is
   *  hit within it; a box ignores it). */
  containsPoint(point: WorldPoint, slop?: number): boolean;
  rotatedBounds(): WorldRect;
}

export interface SpriteNode extends BoardNode {
  // Mutable: the live-drag merge re-adopts it each update() — a blob's MIME
  // (hence the kind) can arrive after the node was created.
  kind: SpriteKind;
  readonly blobHash: string;
  /** Card text for kinds drawn as a card (files; media without a poster):
   *  the original filename and a detail line (type · size · duration). */
  readonly label: string;
  readonly detail: string;
  /** Video/audio: the server made a poster pyramid (thumb…medium) to draw.
   *  Their `full` level is the media itself, never an image. */
  readonly poster: boolean;
  /** The poster's renderer revision (0: never redrawn); in its URL. */
  readonly posterRev?: number;
  /** 3D models: how the model is viewed (item metadata `model`). */
  readonly model?: ModelSettings;
  /** Palettes: their colours (item metadata `palette.colors`). */
  readonly colors?: string[];
  /** The colour wheel: its picker state and saved palettes. */
  readonly wheel?: WheelState;
  /** YouTube videos: which video, its clip (in / out points) and title
   *  (item metadata `youtube`). The blob, when there is one, is its
   *  thumbnail. */
  readonly youtube?: YoutubeClip;
  /** PDFs: the page on show (item metadata `pdf`). */
  readonly pdf?: PdfState;
  /** Drawn lines: their joints, style and joined ends (metadata `stroke`). */
  readonly stroke?: Stroke;
  /** Plugins: which one (item metadata `vst`), the plugin item its output
   *  is cabled to (`vst_to`) and the size of its own editor, once known
   *  (`vst_view`: the node is then a strip over that editor). */
  readonly vst?: {
    uid: string;
    instrument: boolean;
    to: string | null;
    view: { w: number; h: number } | null;
  };
}

/** A note: painted by the NoteTextureSource from its text (pretext layout). */
export interface NoteNode extends BoardNode {
  readonly kind: 'note';
  readonly text: string;
  /** Text scale (content_json.scale): metrics multiply by it. */
  readonly textScale: number;
  /** Font, size, weight, alignment, text colour, markdown (content_json.style). */
  readonly style: NoteStyle;
  readonly bgColor: string | null;
}

/** Every node the canvas paints. */
export type CanvasNode = SpriteNode | NoteNode;

/** Geometry the interaction layer can patch on any node kind. */
export type NodePatch = Partial<
  Pick<
    BoardNode,
    'x' | 'y' | 'width' | 'height' | 'rotation' | 'flipX' | 'flipY' | 'opacity' | 'crop'
  >
>;

/**
 * One committed node change. `kind` is the persistence-routing kind: 'note'
 * routes to the notes API, everything sprite-based routes to item batch ops.
 */
export type NodeChange = { id: string; kind: 'item' | 'note'; patch: NodePatch };

export const nodeChangeKind = (node: BoardNode): NodeChange['kind'] =>
  node.kind === 'note' ? 'note' : 'item';

/**
 * Shared node geometry, spread onto every node the adapters build. The
 * methods read `this`, so mutating a node's fields mid-drag is immediately
 * reflected in hit tests and culling.
 */
export const nodeGeometry = {
  /** Rotation-aware hit test (the canvas's hitTest math). */
  containsPoint(this: BoardNode, point: WorldPoint): boolean {
    const centerX = this.x + this.width / 2;
    const centerY = this.y + this.height / 2;
    const radians = (-this.rotation * Math.PI) / 180;
    const localX =
      (point.x - centerX) * Math.cos(radians) - (point.y - centerY) * Math.sin(radians);
    const localY =
      (point.x - centerX) * Math.sin(radians) + (point.y - centerY) * Math.cos(radians);
    return Math.abs(localX) <= this.width / 2 && Math.abs(localY) <= this.height / 2;
  },
  /** Rotation-aware AABB (the canvas's visibility-culling math). */
  rotatedBounds(this: BoardNode): WorldRect {
    const radians = (this.rotation * Math.PI) / 180;
    const halfWidth =
      (Math.abs(this.width * Math.cos(radians)) + Math.abs(this.height * Math.sin(radians))) / 2;
    const halfHeight =
      (Math.abs(this.width * Math.sin(radians)) + Math.abs(this.height * Math.cos(radians))) / 2;
    const centerX = this.x + this.width / 2;
    const centerY = this.y + this.height / 2;
    return {
      left: centerX - halfWidth,
      top: centerY - halfHeight,
      right: centerX + halfWidth,
      bottom: centerY + halfHeight,
    };
  },
};
