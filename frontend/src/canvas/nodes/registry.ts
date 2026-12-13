import { PANEL_RADIUS, STRIP_RADIUS } from '@/color/wheelLayout';
import { MIN_SCREEN_SIZE_PX } from '@/components/interactionConstants';
import { vstUnit } from '@/vst/items';
import { CardTextureSource } from './CardTextureSource';
import { PaletteTextureSource, WheelTextureSource } from './ColorTextureSources';
import { GifTextureSource } from './GifTextureSource';
import { ModelTextureSource } from './ModelTextureSource';
import type { NodeRenderer } from './NodeRenderer';
import { NoteTextureSource } from './NoteTextureSource';
import { PyramidTextureSource } from './PyramidTextureSource';
import { SpriteRenderer } from './SpriteRenderer';
import type { TextureSource } from './TextureSource';
import type { CanvasNode, NodeCapabilities, NodeKind } from './types';
import { VST_CARD_RADIUS, VstTextureSource } from './VstTextureSource';

export type TextureSourceDeps = {
  onChange: () => void;
  /** Static-pyramid fallback for animated kinds whose decode fails. */
  fallback?: TextureSource;
};

export type NodeKindRegistration = {
  rendererFactory: () => NodeRenderer;
  textureSourceFactory: (deps: TextureSourceDeps) => TextureSource<CanvasNode> | TextureSource;
  defaults: { freeTransform: boolean; minSize: number };
  capabilities: NodeCapabilities;
  /** A kind with its own rounded shape (the colour tools, plugins): the corner
   *  radius, world units, that its selection and hover outlines follow.
   *  Everything else is outlined square. */
  outlineRadius?: (width: number, height: number, node: OutlinedNode) => number;
};

/** What an outline's radius is read from. */
type OutlinedNode = Pick<CanvasNode, 'kind' | 'width' | 'height'> & {
  vst?: { view?: { w: number; h: number } | null };
};

const spriteCapabilities: NodeCapabilities = {
  resizable: true,
  rotatable: true,
  // Images are aspect-locked by default; Shift unlocks (§3).
  freeTransform: false,
  groupable: true,
  editable: false,
  flippable: true,
};

export const nodeKindRegistry = {
  image: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: (deps: TextureSourceDeps) => new PyramidTextureSource(deps.onChange),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: spriteCapabilities,
  },
  gif: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: (deps: TextureSourceDeps) => {
      if (!deps.fallback) throw new Error('gif texture source needs the pyramid fallback');
      return new GifTextureSource(deps.fallback, deps.onChange);
    },
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: spriteCapabilities,
  },
  // Phase 11 kinds. Media draw their server-made poster through the image
  // pyramid (clamped to `medium`) and fall back to a card until it exists;
  // files are always cards. Cards carry text, so they don't mirror.
  video: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: (deps: TextureSourceDeps) => new PyramidTextureSource(deps.onChange),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: spriteCapabilities,
  },
  audio: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: (deps: TextureSourceDeps) => new PyramidTextureSource(deps.onChange),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: { ...spriteCapabilities, flippable: false },
  },
  // 3D models: views rendered by the model worker, a card until the first
  // arrives. A viewport has any proportions, but keeps them unless Shift.
  model: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: (deps: TextureSourceDeps) => new ModelTextureSource(deps.onChange),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: { ...spriteCapabilities, flippable: false },
  },
  // Colour tools: blob-less items painted from their metadata. Palettes
  // behave like any item; the wheel doesn't rotate (its live controls sit
  // upright over it while it's selected).
  palette: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: () => new PaletteTextureSource(),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: { ...spriteCapabilities, flippable: false },
    outlineRadius: (_width: number, height: number) => height * STRIP_RADIUS,
  },
  colorwheel: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: () => new WheelTextureSource(),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: { ...spriteCapabilities, flippable: false, rotatable: false },
    outlineRadius: (width: number) => width * PANEL_RADIUS,
  },
  // Plugins (VST): a card with ports — and, under it, the plugin's own
  // editor — painted from the item, from what the plugin host says of it and
  // from the host's pictures (ports: vst/items.ts, cables: BoardCanvas).
  vst: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: () => new VstTextureSource(),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: { ...spriteCapabilities, flippable: false, rotatable: false },
    outlineRadius: (_width: number, _height: number, node: OutlinedNode) =>
      VST_CARD_RADIUS * vstUnit(node),
  },
  file: {
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: () => new CardTextureSource(),
    defaults: { freeTransform: false, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: { ...spriteCapabilities, flippable: false },
  },
  note: {
    // Notes are sprites like images — same renderer, same z-order — whose
    // texture is painted from their text. Only Editing uses the DOM.
    rendererFactory: () => new SpriteRenderer(),
    textureSourceFactory: () => new NoteTextureSource(),
    // §4 RULE 5: notes get the same 8-zone shell, but default to free
    // transform (the sanctioned note exception).
    defaults: { freeTransform: true, minSize: MIN_SCREEN_SIZE_PX },
    capabilities: {
      resizable: true,
      rotatable: true,
      freeTransform: true,
      // The notes table has no group_id column yet.
      groupable: false,
      editable: true,
      flippable: false,
    },
  },
} satisfies Record<NodeKind, NodeKindRegistration>;

/** The corner radius (world units) a node's outline follows: its own
 *  rounded shape for the colour tools, 0 (square) for everything else. */
export function outlineRadius(node: OutlinedNode): number {
  const kind: NodeKindRegistration = nodeKindRegistry[node.kind];
  return kind.outlineRadius?.(node.width, node.height, node) ?? 0;
}
