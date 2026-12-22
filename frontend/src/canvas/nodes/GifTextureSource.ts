import { Texture } from 'pixi.js';
import { blobUrl } from '@/api/client';
import { closeGif, decodeGif, type GifDecode, gifDecodingSupported } from '../gif';
import type { TextureSource } from './TextureSource';
import type { SpriteNode } from './types';

/** Where one GIF item is in its animation (its timeline's state). */
export type GifState = {
  playing: boolean;
  /** Into the loop, ms. */
  timeMs: number;
  totalMs: number;
  frameIndex: number;
  frameCount: number;
};

/**
 * Animated GIF frames decoded from the original blob bytes (the pyramid only
 * carries a first-frame poster). Decodes are keyed by blob hash, so two
 * items sharing a blob share one decode; each ITEM keeps its own clock and
 * can be paused and scrubbed on its own (its timeline, `GifPlayer`). `sync`
 * says which hashes are still GIFs and which items show one. Anything
 * undecodable falls back to the static pyramid.
 */
export class GifTextureSource implements TextureSource {
  private readonly decoded = new Map<string, GifDecode | null>();
  private readonly loading = new Set<string>();
  /** Per item: ms into its loop. */
  private readonly time = new Map<string, number>();
  /** Items stopped on a frame. */
  private readonly paused = new Set<string>();
  private readonly textures = new Map<string, Texture>();
  /** Item id → its blob hash, for the items on the board. */
  private referenced = new Map<string, string>();
  private lastTick: number | null = null;

  constructor(
    private readonly fallback: TextureSource,
    private readonly onChange: () => void,
  ) {}

  texture(node: SpriteNode, level: string): Texture {
    const decode = this.decoded.get(node.blobHash);
    if (!decode) return this.fallback.texture(node, level);
    const frameIndex = frameAt(decode, this.time.get(node.id) ?? 0);
    const key = `gif:${node.blobHash}:${frameIndex}`;
    const existing = this.textures.get(key);
    if (existing) return existing;
    const frame = decode.frames[frameIndex] ?? decode.frames[0];
    if (!frame) return Texture.WHITE;
    const texture = Texture.from(frame.bitmap);
    this.textures.set(key, texture);
    return texture;
  }

  /**
   * Reconcile with the latest board state: drop decodes whose hash is no
   * longer a GIF blob, start decodes for the items' hashes, and forget the
   * clocks of items that are gone. Clocks only advance for items on the
   * board, so a filtered-out GIF resumes from the frame it was hidden on.
   */
  sync(activeHashes: ReadonlySet<string>, items: ReadonlyMap<string, string>): void {
    for (const hash of [...this.decoded.keys()]) {
      if (!activeHashes.has(hash)) this.forget(hash);
    }
    this.referenced = new Map(items);
    for (const id of [...this.time.keys()]) if (!items.has(id)) this.time.delete(id);
    for (const id of [...this.paused]) if (!items.has(id)) this.paused.delete(id);
    for (const hash of new Set(items.values())) {
      if (activeHashes.has(hash)) this.ensure(hash);
    }
  }

  tick(nowMs: number): boolean {
    if (!gifDecodingSupported()) return false;
    if (this.decoded.size === 0) return false;
    const dt = Math.min(nowMs - (this.lastTick ?? nowMs), 100);
    this.lastTick = nowMs;
    if (dt <= 0) return false;
    let changed = false;
    for (const [id, hash] of this.referenced) {
      if (this.paused.has(id)) continue;
      const decode = this.decoded.get(hash);
      if (!decode || decode.frames.length < 2) continue;
      const before = this.time.get(id) ?? 0;
      const after = (before + dt) % decode.totalMs;
      this.time.set(id, after);
      if (frameAt(decode, after) !== frameAt(decode, before)) changed = true;
    }
    return changed;
  }

  /** An item's timeline, or `null` until its frames are decoded (or when
   *  they can't be: a still GIF, a browser without the decoder). */
  state(id: string): GifState | null {
    const hash = this.referenced.get(id);
    const decode = hash ? this.decoded.get(hash) : null;
    if (!decode || decode.frames.length < 2 || decode.totalMs <= 0) return null;
    const timeMs = (this.time.get(id) ?? 0) % decode.totalMs;
    return {
      playing: !this.paused.has(id),
      timeMs,
      totalMs: decode.totalMs,
      frameIndex: frameAt(decode, timeMs),
      frameCount: decode.frames.length,
    };
  }

  setPlaying(id: string, playing: boolean): void {
    if (playing) this.paused.delete(id);
    else this.paused.add(id);
    this.onChange();
  }

  /** Move an item's clock to `ms` into the loop (wrapped). */
  seek(id: string, ms: number): void {
    const state = this.state(id);
    if (!state) return;
    this.time.set(id, ((ms % state.totalMs) + state.totalMs) % state.totalMs);
    this.onChange();
  }

  /** Move an item to the start of frame `index` (wrapped). */
  seekFrame(id: string, index: number): void {
    const hash = this.referenced.get(id);
    const decode = hash ? this.decoded.get(hash) : null;
    if (!decode || decode.frames.length === 0) return;
    const count = decode.frames.length;
    const target = ((index % count) + count) % count;
    let start = 0;
    for (let i = 0; i < target; i += 1) start += decode.frames[i]?.durationMs ?? 0;
    this.time.set(id, start);
    this.onChange();
  }

  dispose(): void {
    for (const decode of this.decoded.values()) if (decode) closeGif(decode);
    this.decoded.clear();
    this.time.clear();
    this.paused.clear();
    this.textures.clear();
  }

  /**
   * Start decoding a GIF's frames once per hash. `decodeGif` returns `null`
   * when unsupported/failed, which is cached as "static fallback" so we don't
   * hammer the endpoint on every frame tick.
   */
  private ensure(hash: string): void {
    if (this.decoded.has(hash) || this.loading.has(hash)) return;
    this.loading.add(hash);
    void decodeGif(blobUrl(hash, 'full')).then((decode) => {
      this.loading.delete(hash);
      this.decoded.set(hash, decode);
      this.onChange();
    });
  }

  /** Drop a GIF's frames and any textures derived from them. */
  private forget(hash: string): void {
    const decode = this.decoded.get(hash);
    if (decode) closeGif(decode);
    this.decoded.delete(hash);
    for (const key of [...this.textures.keys()]) {
      if (key.startsWith(`gif:${hash}:`)) this.textures.delete(key);
    }
    this.onChange();
  }
}

/** Which frame is showing `elapsed` ms into a GIF's loop. */
export function frameAt(decode: Pick<GifDecode, 'frames' | 'totalMs'>, elapsed: number): number {
  const count = decode.frames.length;
  if (count === 0 || decode.totalMs <= 0) return 0;
  let accumulator = ((elapsed % decode.totalMs) + decode.totalMs) % decode.totalMs;
  for (let i = 0; i < count; i += 1) {
    const duration = decode.frames[i]?.durationMs ?? 0;
    if (accumulator < duration) return i;
    accumulator -= duration;
  }
  return count - 1;
}
