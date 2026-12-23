/**
 * Drawn lines (the `stroke` item, blob-less): the pure parts.
 *
 * A stroke is a chain of joints. Drawing smooths the pointer's path (on by
 * default: a hand-drawn wobble is evened out, a nearly straight line is
 * made straight), then lays joints along it no further apart than a bone's
 * length. Each end may be joined to a node — the node it was drawn from or
 * to. When a joined node moves, the stroke follows: its ends go where the
 * nodes put them and every joint keeps its place along the line between
 * the ends and its distance off it (a simple bend, not a skeleton). Pulled
 * out past twice a bone's length, a bone splits in two: the chain grows
 * joints rather than stretching thin, and stays one chain.
 *
 * Joints are stored in the item's box, 0–1 across and down, so a stroke
 * moves, scales and turns like any other node. Whenever its joints are
 * rewritten (drawn, a joined node moved, a joint dragged) the box is fitted
 * to them again, upright.
 */

import { MAX_ZOOM } from '../canvas/coordinates';

export const STROKE_TYPE = 'stroke';

export type Point = { x: number; y: number };
export type StrokeDash = 'solid' | 'dashed' | 'dotted';
export type StrokeEnd = 'none' | 'arrow';

/** Where an end is joined: a node, and the point on it (0–1 across and
 *  down its own box, as it is turned). */
export type Anchor = { id: string; u: number; v: number };

export type StrokeStyle = {
  /** Screen px fully zoomed in; less further out ({@link lineWidthAt}). */
  width: number;
  /** A colour; null: the board's ink (follows the theme). */
  color: string | null;
  dash: StrokeDash;
  start: StrokeEnd;
  end: StrokeEnd;
  /** Drawn as a curve through its joints (else straight between them). */
  smooth: boolean;
};

export type Stroke = StrokeStyle & {
  /** The joints, in the item's box (0–1). */
  points: Point[];
  from: Anchor | null;
  to: Anchor | null;
  /** A bone's rest length, world px: past twice it, a bone splits. */
  bone: number;
};

/** A node's box as anchors see it. */
export type Box = { x: number; y: number; width: number; height: number; rotation: number };

export const STROKE_WIDTHS = { thin: 2, medium: 4, thick: 8 } as const;
export const DEFAULT_STYLE: StrokeStyle = {
  width: STROKE_WIDTHS.medium,
  color: null,
  dash: 'solid',
  start: 'none',
  end: 'none',
  smooth: true,
};

/** Colours offered for lines besides the board's ink (and the colour
 *  wheel's, when there is one). */
export const STROKE_COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#30a46c', '#3e63dd', '#8e4ec6'];

/** Joints are laid this far apart at most: screen px, with the whole board
 *  in view (or as drawn, when drawn further out than that). */
export const BONE_SCREEN_PX = 128;

/** How far a drawn line's curve may stray from the smoothed path once its
 *  joints are thinned (screen px, as drawn). */
const THIN_SCREEN_PX = 2;

/** How much of its weight a line keeps on screen with the whole board in
 *  view (all of it fully zoomed in). */
export const LINE_FAR_SCALE = 0.25;

/**
 * How thick a line of `width` (screen px fully zoomed in) is drawn at
 * `zoom`, world px: its whole weight fully zoomed in, easing evenly with
 * each zoom step down to {@link LINE_FAR_SCALE} of it where the whole board
 * is in view (`boardZoom`, state/commands.ts) and further out.
 */
export function lineWidthAt(width: number, zoom: number, boardZoom: number): number {
  const at = Math.max(zoom, 1e-6);
  const far = Math.min(Math.max(boardZoom, 1e-6), MAX_ZOOM / 2);
  const closer = Math.log(at / far) / Math.log(MAX_ZOOM / far);
  const t = Math.min(1, Math.max(0, closer));
  return (width * (LINE_FAR_SCALE + (1 - LINE_FAR_SCALE) * t)) / at;
}

/** A joint handle's size on screen, px: least with the whole board in
 *  view (or further out), most however close in. */
export const JOINT_HANDLE_PX = { least: 12, most: 32 } as const;

/**
 * How big a selected line's joint handles are at `zoom` on a board whose
 * own scale is `boardZoom` (the zoom that shows all of it: `boardZoom` in
 * state/commands.ts). They follow the zoom at half the rate the line does
 * — twice the size four times closer in than the whole board — never
 * smaller than with the whole board in view, and only so big.
 */
export function jointHandlePx(zoom: number, boardZoom: number): number {
  const closer = zoom / boardZoom;
  const px = JOINT_HANDLE_PX.least * Math.sqrt(closer);
  if (!Number.isFinite(px)) return JOINT_HANDLE_PX.least;
  return Math.min(JOINT_HANDLE_PX.most, Math.max(JOINT_HANDLE_PX.least, px));
}

const isPoint = (value: unknown): value is Point =>
  !!value &&
  typeof value === 'object' &&
  Number.isFinite((value as Point).x) &&
  Number.isFinite((value as Point).y);

function anchorFrom(value: unknown): Anchor | null {
  if (!value || typeof value !== 'object') return null;
  const { id, u, v } = value as Record<string, unknown>;
  return typeof id === 'string' && Number.isFinite(u) && Number.isFinite(v)
    ? { id, u: u as number, v: v as number }
    : null;
}

/** A stroke item's stroke (metadata `stroke`), or null when it has none. */
export function strokeFrom(metadata: Record<string, unknown> | null | undefined): Stroke | null {
  const raw = metadata?.stroke;
  if (!raw || typeof raw !== 'object') return null;
  const stroke = raw as Record<string, unknown>;
  const points = Array.isArray(stroke.points)
    ? stroke.points.flatMap((point) =>
        Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)
          ? [{ x: point[0] as number, y: point[1] as number }]
          : isPoint(point)
            ? [{ x: point.x, y: point.y }]
            : [],
      )
    : [];
  if (points.length < 2) return null;
  const pick = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
    options.includes(value as T) ? (value as T) : fallback;
  const width = Number(stroke.width);
  const bone = Number(stroke.bone);
  return {
    points,
    width: Number.isFinite(width) && width > 0 ? width : DEFAULT_STYLE.width,
    color: typeof stroke.color === 'string' ? stroke.color : null,
    dash: pick(stroke.dash, ['solid', 'dashed', 'dotted'], 'solid'),
    start: pick(stroke.start, ['none', 'arrow'], 'none'),
    end: pick(stroke.end, ['none', 'arrow'], 'none'),
    smooth: stroke.smooth !== false,
    from: anchorFrom(stroke.from),
    to: anchorFrom(stroke.to),
    bone: Number.isFinite(bone) && bone > 0 ? bone : 64,
  };
}

/** A stroke as item metadata (joints rounded to a millionth of the box:
 *  well under a pixel on the largest line). */
export function strokeMetadata(stroke: Stroke): Record<string, unknown> {
  const r = (value: number) => Math.round(value * 1e6) / 1e6;
  return {
    ...stroke,
    points: stroke.points.map((point) => [r(point.x), r(point.y)]),
  };
}

// ------------------------------------------------------------ geometry

const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y });
const scale = (a: Point, k: number): Point => ({ x: a.x * k, y: a.y * k });
const length = (a: Point) => Math.hypot(a.x, a.y);
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** A point of a box (0–1 across and down it, as it is turned) in the world. */
export function boxPoint(box: Box, u: number, v: number): Point {
  const local = { x: (u - 0.5) * box.width, y: (v - 0.5) * box.height };
  const radians = (box.rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    x: box.x + box.width / 2 + local.x * cos - local.y * sin,
    y: box.y + box.height / 2 + local.x * sin + local.y * cos,
  };
}

/** A world point as a point of a box (the inverse of {@link boxPoint}). */
export function pointInBox(box: Box, point: Point): { u: number; v: number } {
  const radians = (-box.rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = point.x - (box.x + box.width / 2);
  const dy = point.y - (box.y + box.height / 2);
  const x = dx * cos - dy * sin;
  const y = dx * sin + dy * cos;
  return {
    u: box.width > 0 ? x / box.width + 0.5 : 0.5,
    v: box.height > 0 ? y / box.height + 0.5 : 0.5,
  };
}

/** The stroke's joints in the world, from its item's box (turned and
 *  mirrored as the box is). */
export function worldJoints(
  stroke: Pick<Stroke, 'points'>,
  box: Box & { flipX?: boolean; flipY?: boolean },
): Point[] {
  return stroke.points.map((point) =>
    boxPoint(box, box.flipX ? 1 - point.x : point.x, box.flipY ? 1 - point.y : point.y),
  );
}

/** Room around the joints inside the box (so a straight line has a box). */
export const boxPad = (width: number) => Math.max(width * 2, 4);

/** An upright box around world joints, and the joints in it. */
export function fitBox(
  joints: readonly Point[],
  width: number,
): { box: { x: number; y: number; width: number; height: number }; points: Point[] } {
  const pad = boxPad(width);
  const xs = joints.map((point) => point.x);
  const ys = joints.map((point) => point.y);
  const left = Math.min(...xs) - pad;
  const top = Math.min(...ys) - pad;
  const w = Math.max(...xs) + pad - left;
  const h = Math.max(...ys) + pad - top;
  return {
    box: { x: left, y: top, width: w, height: h },
    points: joints.map((point) => ({ x: (point.x - left) / w, y: (point.y - top) / h })),
  };
}

/**
 * The joints with their ends moved to `start` and `end`. Every joint keeps
 * its place along the line between the ends and its distance off it — so a
 * stretched curve keeps the height of its bends. Joined at both ends to one
 * node, the whole drawing turns and scales with it instead (an annotation).
 */
export function bend(joints: readonly Point[], start: Point, end: Point, rigid = false): Point[] {
  const first = joints[0];
  const last = joints.at(-1);
  if (!first || !last) return [...joints];
  const chord = sub(last, first);
  const span = length(chord);
  const next = sub(end, start);
  const nextSpan = length(next);
  if (span < 1e-6 || nextSpan < 1e-6) {
    // No line between the ends to measure along: carry everything along
    // with the first end (and the last joint to its end).
    const shift = sub(start, first);
    const moved = joints.map((joint) => add(joint, shift));
    moved[moved.length - 1] = { ...end };
    if (moved.length > 1) moved[0] = { ...start };
    return moved;
  }
  const along = scale(chord, 1 / span);
  const across = { x: -along.y, y: along.x };
  const nextAlong = scale(next, 1 / nextSpan);
  const nextAcross = { x: -nextAlong.y, y: nextAlong.x };
  const ratio = rigid ? nextSpan / span : 1;
  return joints.map((joint, index) => {
    if (index === 0) return { ...start };
    if (index === joints.length - 1) return { ...end };
    const offset = sub(joint, first);
    const t = (offset.x * along.x + offset.y * along.y) / span;
    const d = (offset.x * across.x + offset.y * across.y) * ratio;
    return add(add(start, scale(next, t)), scale(nextAcross, d));
  });
}

// --------------------------------------------------------------- curves

/** A point of the centripetal Catmull-Rom curve between b and c. */
function catmull(a: Point, b: Point, c: Point, d: Point, t: number): Point {
  const alpha = 0.5;
  const knot = (p: Point, q: Point, k: number) => k + Math.max(dist(p, q), 1e-6) ** alpha;
  const t0 = 0;
  const t1 = knot(a, b, t0);
  const t2 = knot(b, c, t1);
  const t3 = knot(c, d, t2);
  const u = t1 + (t2 - t1) * t;
  const lerp = (p: Point, q: Point, from: number, to: number) =>
    add(scale(p, (to - u) / (to - from)), scale(q, (u - from) / (to - from)));
  const a1 = lerp(a, b, t0, t1);
  const a2 = lerp(b, c, t1, t2);
  const a3 = lerp(c, d, t2, t3);
  const b1 = lerp(a1, a2, t0, t2);
  const b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}

/** The point `t` (0–1) of the way along bone `index` (joints index → index+1),
 *  on the curve when `smooth`. */
export function onBone(joints: readonly Point[], index: number, t: number, smooth: boolean): Point {
  const b = joints[index] as Point;
  const c = joints[index + 1] as Point;
  if (!smooth || joints.length < 3) return add(b, scale(sub(c, b), t));
  const a = joints[index - 1] ?? add(b, sub(b, c));
  const d = joints[index + 2] ?? add(c, sub(c, b));
  return catmull(a, b, c, d, t);
}

/** The line to draw through the joints: the curve, sampled densely enough
 *  to look round, or the joints themselves. */
export function strokePath(joints: readonly Point[], smooth: boolean, width = 4): Point[] {
  if (!smooth || joints.length < 3) return joints.map((joint) => ({ ...joint }));
  const path: Point[] = [{ ...(joints[0] as Point) }];
  for (let index = 0; index < joints.length - 1; index += 1) {
    const span = dist(joints[index] as Point, joints[index + 1] as Point);
    // About one sample every 1.5 stroke widths, 2 to 24 a bone.
    const steps = Math.max(2, Math.min(24, Math.ceil(span / Math.max(1, width * 1.5))));
    for (let step = 1; step <= steps; step += 1)
      path.push(onBone(joints, index, step / steps, true));
  }
  return path;
}

/** Bones longer than `past` rest lengths (twice, by default) split into
 *  bones of a rest length or less, along the same curve — so a stretched
 *  chain grows joints and stays one chain. */
export function grow(joints: readonly Point[], bone: number, smooth: boolean, past = 2): Point[] {
  if (!(bone > 0)) return [...joints];
  const out: Point[] = [{ ...(joints[0] as Point) }];
  for (let index = 0; index < joints.length - 1; index += 1) {
    const span = dist(joints[index] as Point, joints[index + 1] as Point);
    if (span > bone * past) {
      const pieces = Math.ceil(span / bone);
      for (let piece = 1; piece < pieces; piece += 1)
        out.push(onBone(joints, index, piece / pieces, smooth));
    }
    out.push({ ...(joints[index + 1] as Point) });
  }
  return out;
}

/** Ramer–Douglas–Peucker: the fewest points within `tolerance` of the path. */
export function simplify(points: readonly Point[], tolerance: number): Point[] {
  return simplified(points, tolerance).map((index) => ({ ...(points[index] as Point) }));
}

/** {@link simplify}, as the indices of the points it keeps. */
function simplified(points: readonly Point[], tolerance: number): number[] {
  if (points.length < 3) return points.map((_, index) => index);
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [from, to] = stack.pop() as [number, number];
    let worst = -1;
    let worstAt = -1;
    for (let index = from + 1; index < to; index += 1) {
      const off = distanceToSegment(
        points[index] as Point,
        points[from] as Point,
        points[to] as Point,
      );
      if (off > worst) {
        worst = off;
        worstAt = index;
      }
    }
    if (worst > tolerance && worstAt > 0) {
      keep[worstAt] = 1;
      stack.push([from, worstAt], [worstAt, to]);
    }
  }
  return points.flatMap((_, index) => (keep[index] ? [index] : []));
}

/**
 * Fewer joints for a smoothed path, as a curve is drawn through them:
 * `kept` (indices into `path`, its ends among them) less every joint the
 * curve can do without — the one whose loss bends it least first — while
 * the curve through the rest stays within `tolerance` of the path and no
 * bone grows longer than `bone`. Joints a straight cut (RDP) needs on a
 * bend, a curve mostly doesn't.
 */
function thinned(
  path: readonly Point[],
  kept: readonly number[],
  tolerance: number,
  bone: number,
): number[] {
  const at = [...kept];
  // How far the curve strays from the path near joint j once j is taken out
  // (a curve's bone depends on the joints either side of it, so only the
  // bones from j-2 to j+2 change). Infinity: it has to stay.
  const loss = (j: number): number => {
    if (j <= 0 || j >= at.length - 1) return Number.POSITIVE_INFINITY;
    if (dist(path[at[j - 1] as number] as Point, path[at[j + 1] as number] as Point) > bone)
      return Number.POSITIVE_INFINITY;
    const low = Math.max(0, j - 3);
    const high = Math.min(at.length - 1, j + 3);
    const joints = [...at.slice(low, j), ...at.slice(j + 1, high + 1)].map(
      (index) => path[index] as Point,
    );
    // The changed bones, by their place in `joints` (j is gone from it).
    const first = Math.max(0, j - 2) - low;
    const last = Math.min(at.length - 1, j + 2) - low - 1;
    const curve: Point[] = [];
    for (let index = first; index < last; index += 1)
      for (let step = index === first ? 0 : 1; step <= 16; step += 1)
        curve.push(onBone(joints, index, step / 16, true));
    let worst = 0;
    const from = at[Math.max(0, j - 2)] as number;
    const to = at[Math.min(at.length - 1, j + 2)] as number;
    for (let index = from; index <= to; index += 1) {
      worst = Math.max(worst, distanceToPath(path[index] as Point, curve));
      if (worst > tolerance) break;
    }
    return worst;
  };
  const losses = at.map((_, j) => loss(j));
  for (;;) {
    let best = -1;
    for (let j = 1; j < at.length - 1; j += 1)
      if (
        (losses[j] as number) <= tolerance &&
        (best < 0 || (losses[j] as number) < (losses[best] as number))
      )
        best = j;
    if (best < 0) return at;
    at.splice(best, 1);
    losses.splice(best, 1);
    for (let j = Math.max(1, best - 3); j <= Math.min(at.length - 2, best + 2); j += 1)
      losses[j] = loss(j);
  }
}

export function distanceToSegment(point: Point, a: Point, b: Point): number {
  const ab = sub(b, a);
  const span = ab.x * ab.x + ab.y * ab.y;
  const t =
    span > 0
      ? Math.max(0, Math.min(1, ((point.x - a.x) * ab.x + (point.y - a.y) * ab.y) / span))
      : 0;
  return dist(point, add(a, scale(ab, t)));
}

/** The nearest distance from a point to a path. */
export function distanceToPath(point: Point, path: readonly Point[]): number {
  if (path.length === 1) return dist(point, path[0] as Point);
  let best = Number.POSITIVE_INFINITY;
  for (let index = 0; index < path.length - 1; index += 1)
    best = Math.min(best, distanceToSegment(point, path[index] as Point, path[index + 1] as Point));
  return best;
}

/** The pointer's path resampled every `step` along it. */
function resample(points: readonly Point[], step: number): Point[] {
  const out: Point[] = [{ ...(points[0] as Point) }];
  let carried = 0;
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1] as Point;
    const b = points[index] as Point;
    const span = dist(a, b);
    let at = step - carried;
    while (at <= span) {
      out.push(add(a, scale(sub(b, a), at / span)));
      at += step;
    }
    carried = span - (at - step);
  }
  const last = points.at(-1) as Point;
  if (dist(out.at(-1) as Point, last) > step * 0.25) out.push({ ...last });
  else out[out.length - 1] = { ...last };
  return out;
}

/**
 * Joints for a freshly drawn path (world px; `zoom`: screen px per world px
 * as it was drawn; `boardZoom`: the board's own scale, the zoom that shows
 * all of it). Smoothed: the wobble of a hand evened out, and a path that is
 * nearly straight made straight. Then the fewest joints that keep its
 * shape, and more wherever two would be further apart than a bone — a
 * bone measured on the board as a whole, not at whatever zoom it was drawn
 * at (unless drawn further out than that), so a board of large pictures
 * spread wide has long bones however close in a line is drawn.
 */
export function drawnJoints(
  samples: readonly Point[],
  zoom: number,
  smooth: boolean,
  boardZoom = zoom,
): { joints: Point[]; bone: number } {
  const px = 1 / Math.max(zoom, 1e-6);
  const scale = Math.min(zoom, Number.isFinite(boardZoom) && boardZoom > 0 ? boardZoom : zoom);
  const bone = BONE_SCREEN_PX / Math.max(scale, 1e-6);
  const raw = samples.filter(
    (point, index) => index === 0 || dist(point, samples[index - 1] as Point) > 0.5 * px,
  );
  if (raw.length < 2) {
    const at = samples[0] ?? { x: 0, y: 0 };
    return { joints: [{ ...at }, { x: at.x + px, y: at.y }], bone };
  }
  const first = raw[0] as Point;
  const last = raw.at(-1) as Point;
  let path = raw;
  if (smooth) {
    path = resample(raw, 2 * px);
    // Even out the wobble: a few passes of a small blur, ends held.
    for (let pass = 0; pass < 4; pass += 1) {
      path = path.map((point, index) => {
        const before = path[index - 1];
        const after = path[index + 1];
        if (!before || !after) return point;
        return {
          x: (before.x + point.x * 2 + after.x) / 4,
          y: (before.y + point.y * 2 + after.y) / 4,
        };
      });
    }
    // Nearly straight: straight.
    const span = dist(first, last);
    const off = Math.max(...path.map((point) => distanceToSegment(point, first, last)));
    if (span > 8 * px && off <= Math.max(4 * px, span * 0.035)) path = [first, last];
  }
  let kept = simplified(path, 1.2 * px);
  // Drawn as a curve, it needs fewer of them.
  if (smooth) kept = thinned(path, kept, THIN_SCREEN_PX * px, bone);
  // Joints a bone apart at most.
  return {
    joints: grow(
      kept.map((index) => ({ ...(path[index] as Point) })),
      bone,
      smooth,
      1,
    ),
    bone,
  };
}

// --------------------------------------------------------------- drawing

/** The pieces of a path to draw for a dash style (world px): the path whole,
 *  or its dashes (each a short path). Dots are dashes of no length, drawn
 *  with round caps. */
export function dashes(path: readonly Point[], dash: StrokeDash, width: number): Point[][] {
  if (dash === 'solid' || path.length < 2) return [path.map((point) => ({ ...point }))];
  const on = dash === 'dashed' ? width * 3 : 0.001;
  const off = dash === 'dashed' ? width * 2.2 : width * 2;
  const pieces: Point[][] = [];
  let current: Point[] = [{ ...(path[0] as Point) }];
  let drawing = true;
  let left = on;
  for (let index = 1; index < path.length; index += 1) {
    let a = path[index - 1] as Point;
    const b = path[index] as Point;
    let span = dist(a, b);
    while (span > 0) {
      const take = Math.min(left, span);
      const point = add(a, scale(sub(b, a), take / span));
      if (drawing) current.push(point);
      span -= take;
      left -= take;
      a = point;
      if (left <= 1e-9) {
        if (drawing) pieces.push(current);
        drawing = !drawing;
        left = drawing ? on : off;
        current = [{ ...a }];
      }
    }
  }
  if (drawing && current.length > 1) pieces.push(current);
  return pieces;
}

/** An arrowhead at the end of a path: its tip and two back corners, and
 *  where the line should stop under it (so a thick line doesn't poke out
 *  of its tip). */
export function arrowHead(
  path: readonly Point[],
  width: number,
): { tip: Point; left: Point; right: Point; base: Point } | null {
  const tip = path.at(-1);
  if (!tip || path.length < 2) return null;
  const size = Math.max(width * 3.2, 9);
  // The direction it arrives from: a point a head's length back along it.
  let back = path.at(-2) as Point;
  for (let index = path.length - 2; index >= 0; index -= 1) {
    back = path[index] as Point;
    if (dist(back, tip) >= size) break;
  }
  const span = dist(back, tip);
  if (span < 1e-6) return null;
  const along = scale(sub(tip, back), 1 / span);
  const across = { x: -along.y, y: along.x };
  const base = sub(tip, scale(along, size));
  return {
    tip,
    left: add(base, scale(across, size * 0.55)),
    right: sub(base, scale(across, size * 0.55)),
    base: sub(tip, scale(along, size * 0.6)),
  };
}

/** A path with its end drawn back to `to` (under an arrowhead). */
export function trimEnd(path: readonly Point[], to: Point): Point[] {
  const out = path.map((point) => ({ ...point }));
  out[out.length - 1] = { ...to };
  // Points past where it now stops would double back.
  while (out.length > 2) {
    const before = out[out.length - 2] as Point;
    const tip = path.at(-1) as Point;
    if (dist(before, tip) > dist(to, tip)) break;
    out.splice(out.length - 2, 1);
  }
  return out;
}

// ------------------------------------------------------------ clipping

/** The boxes a line's joined ends stop short of (null: that end is free). */
export type StrokeClip = { start: Box | null; end: Box | null };

/** How far outside a joined node's edge a line stops, world px. */
export const endGap = (width: number) => width + 2;

const insideBox = (box: Box, point: Point) => {
  const { u, v } = pointInBox(box, point);
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
};

const grownBox = (box: Box, by: number): Box => ({
  x: box.x - by,
  y: box.y - by,
  width: box.width + by * 2,
  height: box.height + by * 2,
  rotation: box.rotation,
});

const pathLength = (path: readonly Point[]) =>
  path.reduce(
    (sum, point, index) => (index === 0 ? 0 : sum + dist(path[index - 1] as Point, point)),
    0,
  );

/** Where a path, walked from its start inside `box`, first leaves it: the
 *  segment it leaves on and the point. Null when it starts outside, or
 *  never leaves. */
function leaves(path: readonly Point[], box: Box): { index: number; point: Point } | null {
  if (!path[0] || !insideBox(box, path[0])) return null;
  for (let index = 1; index < path.length; index += 1) {
    const b = path[index] as Point;
    if (insideBox(box, b)) continue;
    const a = path[index - 1] as Point;
    // A box is convex: one crossing between a (in) and b (out).
    let low = 0;
    let high = 1;
    for (let step = 0; step < 24; step += 1) {
      const middle = (low + high) / 2;
      if (insideBox(box, add(a, scale(sub(b, a), middle)))) low = middle;
      else high = middle;
    }
    return { index, point: add(a, scale(sub(b, a), high)) };
  }
  return null;
}

/**
 * The part of a line's path that is drawn: from where it leaves the node its
 * start is joined to, to where it reaches the node its end is joined to —
 * `gap` outside each edge, so a line or arrowhead meets a node without
 * lying over it. Unchanged when that would leave too little of it (nodes
 * overlapping, or the line staying inside one).
 */
export function clippedPath(
  path: readonly Point[],
  start: Box | null,
  end: Box | null,
  gap: number,
): Point[] {
  const whole = path.map((point) => ({ ...point }));
  if (path.length < 2 || (!start && !end)) return whole;
  let out = whole;
  if (start) {
    const at = leaves(out, grownBox(start, gap));
    if (at) out = [at.point, ...out.slice(at.index)];
  }
  if (end) {
    const back = [...out].reverse();
    const at = leaves(back, grownBox(end, gap));
    if (at) out = [at.point, ...back.slice(at.index)].reverse();
  }
  return out.length >= 2 && pathLength(out) >= gap ? out : whole;
}

/** What a stroke's joined ends stop short of, from where its nodes are
 *  (`boxOf`). Nothing when both ends are on one node — a mark drawn on it
 *  is all over it. */
export function strokeClip(
  stroke: Pick<Stroke, 'from' | 'to'>,
  boxOf: (id: string) => Box | null,
): StrokeClip | null {
  const { from, to } = stroke;
  if (from && to && from.id === to.id) return null;
  const start = from ? boxOf(from.id) : null;
  const end = to ? boxOf(to.id) : null;
  return start || end ? { start, end } : null;
}

/** The path a stroke draws (and is hit on): its curve through `joints`,
 *  stopped short of the nodes in `clip`. */
export function visiblePath(
  joints: readonly Point[],
  style: Pick<StrokeStyle, 'smooth' | 'width'>,
  clip?: StrokeClip | null,
): Point[] {
  // Sampled finer than it is thick, so a thick line's bends stay round.
  const path = strokePath(joints, style.smooth, style.width / 4);
  return clip ? clippedPath(path, clip.start, clip.end, endGap(style.width)) : path;
}

/**
 * Where a selected line's joint handles go: on its joints — except that an
 * end stopped short of its node has its handle where the line is drawn to,
 * and a joint on the part not drawn (inside that node) has none (null).
 */
export function jointHandles(
  joints: readonly Point[],
  style: Pick<StrokeStyle, 'smooth' | 'width'>,
  clip: StrokeClip | null,
): (Point | null)[] {
  const all = joints.map((joint) => ({ ...joint }));
  const first = joints[0];
  const last = joints.at(-1);
  if (!clip || !first || !last || joints.length < 2) return all;
  const path = visiblePath(joints, style, clip);
  const drawnFrom = path[0] as Point;
  const drawnTo = path.at(-1) as Point;
  const gap = endGap(style.width);
  const startCut = !!clip.start && dist(drawnFrom, first) > 1e-6;
  const endCut = !!clip.end && dist(drawnTo, last) > 1e-6;
  const hidden = (joint: Point) =>
    (startCut && !!clip.start && insideBox(grownBox(clip.start, gap), joint)) ||
    (endCut && !!clip.end && insideBox(grownBox(clip.end, gap), joint));
  return all.map((joint, index) => {
    if (index === 0) return startCut ? { ...drawnFrom } : joint;
    if (index === all.length - 1) return endCut ? { ...drawnTo } : joint;
    return hidden(joint) ? null : joint;
  });
}

// ------------------------------------------------------------- joining

/**
 * The stroke's joints as its joined nodes put them: each joined end at its
 * point on its node (`boxOf`: where a node is now; null when it's gone —
 * that end stays where it is), the joints between bent to match.
 */
export function pulledJoints(
  stroke: Stroke,
  box: Box & { flipX?: boolean; flipY?: boolean },
  boxOf: (id: string) => Box | null,
): Point[] {
  const joints = worldJoints(stroke, box);
  const fromBox = stroke.from ? boxOf(stroke.from.id) : null;
  const toBox = stroke.to ? boxOf(stroke.to.id) : null;
  if (!fromBox && !toBox) return joints;
  const start =
    fromBox && stroke.from ? boxPoint(fromBox, stroke.from.u, stroke.from.v) : (joints[0] as Point);
  const end =
    toBox && stroke.to ? boxPoint(toBox, stroke.to.u, stroke.to.v) : (joints.at(-1) as Point);
  const same = !!fromBox && !!toBox && stroke.from?.id === stroke.to?.id;
  return bend(joints, start, end, same);
}

/** World px a stroke's joints may drift before it is worth rewriting. */
const SETTLED = 0.01;

/**
 * The stroke rewritten where its joined nodes now put it (`boxOf`, after a
 * change): its joints (grown where a bone was pulled long), an upright box
 * fitted to them, and the item fields that say so. Null when nothing moved.
 */
export function settledStroke(
  stroke: Stroke,
  box: Box & { flipX?: boolean; flipY?: boolean },
  boxOf: (id: string) => Box | null,
): {
  fields: { x: number; y: number; width: number; height: number; rotation: number };
  stroke: Stroke;
} | null {
  const before = worldJoints(stroke, box);
  const pulled = pulledJoints(stroke, box, boxOf);
  const turned = box.rotation !== 0 || box.flipX || box.flipY;
  const moved = pulled.some((joint, index) => dist(joint, before[index] as Point) > SETTLED);
  if (!moved && !turned) return null;
  const joints = grow(pulled, stroke.bone, stroke.smooth);
  const fitted = fitBox(joints, stroke.width);
  return {
    fields: { ...fitted.box, rotation: 0 },
    stroke: { ...stroke, points: fitted.points },
  };
}

/** The anchor for an end drawn at `point` on a node (null: on no node). */
export function anchorAt(node: (Box & { id: string }) | null, point: Point): Anchor | null {
  if (!node) return null;
  const { u, v } = pointInBox(node, point);
  return { id: node.id, u, v };
}

const sameAnchor = (a: Anchor | null, b: Anchor | null) =>
  a === b || (!!a && !!b && a.id === b.id && a.u === b.u && a.v === b.v);

/**
 * A line moved by a gesture of its own goes where the gesture takes it:
 * while the gesture lasts, an end joined to a node it isn't moving lets go
 * of it (an end joined to a node moving with the line keeps it).
 */
export function loosened(stroke: Stroke, moving: ReadonlySet<string>): Stroke {
  const from = stroke.from && moving.has(stroke.from.id) ? stroke.from : null;
  const to = stroke.to && moving.has(stroke.to.id) ? stroke.to : null;
  return from === stroke.from && to === stroke.to ? stroke : { ...stroke, from, to };
}

/**
 * A line moved by a gesture of its own, once put down (`box`: where the
 * gesture left it): an end joined to a node that moved with it keeps that
 * node; every other end joins the node it was put down on (`under`: the
 * topmost one there the gesture didn't move), or none — as an end joint
 * dragged onto a node or off it does.
 */
export function rejoined(
  stroke: Stroke,
  box: Box & { flipX?: boolean; flipY?: boolean },
  moving: ReadonlySet<string>,
  under: (point: Point) => (Box & { id: string }) | null,
): Stroke {
  const joints = worldJoints(stroke, box);
  const end = (anchor: Anchor | null, point: Point | undefined): Anchor | null => {
    if (anchor && moving.has(anchor.id)) return anchor;
    return point ? anchorAt(under(point), point) : null;
  };
  const from = end(stroke.from, joints[0]);
  const to = end(stroke.to, joints.at(-1));
  return sameAnchor(from, stroke.from) && sameAnchor(to, stroke.to)
    ? stroke
    : { ...stroke, from, to };
}

/**
 * A copied line's metadata (`ids`: original → copy, for what was copied
 * with it): an end joined to a node copied with it joins the copy; one
 * joined to a node left behind lets go — else the copy would be pulled
 * back onto the original.
 */
export function rejoinCopy(
  metadata: Record<string, unknown>,
  ids: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const raw = metadata.stroke;
  if (!raw || typeof raw !== 'object') return metadata;
  const stroke = { ...(raw as Record<string, unknown>) };
  for (const end of ['from', 'to'] as const) {
    const anchor = anchorFrom(stroke[end]);
    if (!anchor) continue;
    const copy = ids.get(anchor.id);
    if (copy) stroke[end] = { ...anchor, id: copy };
    else delete stroke[end];
  }
  return { ...metadata, stroke };
}
