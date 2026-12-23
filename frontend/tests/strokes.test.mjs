import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  anchorAt,
  arrowHead,
  bend,
  boxPoint,
  clippedPath,
  dashes,
  distanceToPath,
  drawnJoints,
  endGap,
  fitBox,
  grow,
  jointHandlePx,
  jointHandles,
  lineWidthAt,
  loosened,
  pointInBox,
  pulledJoints,
  rejoinCopy,
  rejoined,
  settledStroke,
  strokeClip,
  strokeFrom,
  strokeMetadata,
  strokePath,
  visiblePath,
  worldJoints,
} from '../src/draw/strokes.ts';

const close = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;
const near = (p, q, tolerance = 1e-6) => close(p.x, q.x, tolerance) && close(p.y, q.y, tolerance);
const span = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** A stroke item's box and stroke, from world joints. */
function made(joints, extra = {}) {
  const fitted = fitBox(joints, 4);
  const stroke = strokeFrom({
    stroke: { points: fitted.points.map((p) => [p.x, p.y]), bone: 64, ...extra },
  });
  return { stroke, box: { ...fitted.box, rotation: 0 } };
}

test('a stroke reads back as it was written, and nonsense is no stroke', () => {
  const { stroke, box } = made([
    { x: 0, y: 0 },
    { x: 100, y: 50 },
  ]);
  assert.equal(stroke.width, 4);
  assert.equal(stroke.dash, 'solid');
  assert.equal(stroke.smooth, true);
  assert.equal(stroke.from, null);
  const again = strokeFrom({ stroke: strokeMetadata({ ...stroke, dash: 'dotted', end: 'arrow' }) });
  assert.equal(again.dash, 'dotted');
  assert.equal(again.end, 'arrow');
  const world = worldJoints(again, box);
  assert.ok(near(world[0], { x: 0, y: 0 }, 1e-3) && near(world[1], { x: 100, y: 50 }, 1e-2));
  assert.equal(strokeFrom({ stroke: { points: [[0, 0]] } }), null, 'one joint is no line');
  assert.equal(strokeFrom({}), null);
  assert.equal(
    strokeFrom({
      stroke: {
        points: [
          [0, 0],
          [1, 1],
        ],
        dash: 'wavy',
      },
    }).dash,
    'solid',
  );
});

test('a hand-drawn, nearly straight line comes out straight, a bone apart at most', () => {
  // 300 px across with a 3 px wobble, drawn at zoom 1.
  const samples = Array.from({ length: 151 }, (_, i) => ({
    x: i * 2,
    y: 100 + Math.sin(i * 0.9) * 3,
  }));
  const { joints, bone } = drawnJoints(samples, 1, true);
  assert.equal(bone, 128);
  assert.ok(near(joints[0], samples[0]) && near(joints.at(-1), samples.at(-1)), 'ends kept');
  for (const joint of joints)
    assert.ok(Math.abs(joint.y - (100 + (joint.x / 300) * (samples.at(-1).y - 100))) < 1e-6);
  for (let i = 1; i < joints.length; i += 1)
    assert.ok(span(joints[i - 1], joints[i]) <= bone + 1e-6, 'joints a bone apart at most');
  assert.ok(joints.length >= 3, `${joints.length} joints`);
  // Drawn zoomed out, a bone is longer in the world (the same on screen).
  assert.equal(drawnJoints(samples, 0.5, true).bone, 256);
});

test('a curve drawn by hand gets half the joints it once did, and runs where it was drawn', () => {
  // An S-curve 600 px across with a fine wobble (25 joints before).
  const ideal = (t) => ({ x: t * 600, y: 200 + Math.sin(t * Math.PI * 2) * 120 });
  const samples = Array.from({ length: 301 }, (_, i) => {
    const point = ideal(i / 300);
    return { x: point.x + Math.sin(i * 1.7) * 0.8, y: point.y + Math.cos(i * 2.3) * 0.8 };
  });
  for (const zoom of [1, 2]) {
    // The same on screen at any zoom.
    const { joints } = drawnJoints(
      samples.map((point) => ({ x: point.x / zoom, y: point.y / zoom })),
      zoom,
      true,
    );
    assert.ok(joints.length <= 14, `${joints.length} joints at zoom ${zoom}`);
    const curve = strokePath(joints, true, 4);
    for (let i = 0; i <= 300; i += 1) {
      const point = ideal(i / 300);
      const off = distanceToPath({ x: point.x / zoom, y: point.y / zoom }, curve) * zoom;
      assert.ok(off <= 2.5, `${off.toFixed(2)} px off the curve drawn`);
    }
    for (let i = 1; i < joints.length; i += 1)
      assert.ok(span(joints[i - 1], joints[i]) * zoom <= 128 + 1e-6, 'a bone apart at most');
  }
});

test('joint handles grow as the board is zoomed in, at half the rate the line does', () => {
  // On a board whose whole shows at zoom 0.25: 12 px there and further out.
  assert.equal(jointHandlePx(0.25, 0.25), 12);
  assert.equal(jointHandlePx(0.05, 0.25), 12);
  // Four times closer, a line is four times as thick; its handles twice as big.
  assert.equal(jointHandlePx(1, 0.25), 24);
  assert.ok(close(jointHandlePx(0.5, 0.25), 12 * Math.SQRT2));
  // Only so big.
  assert.equal(jointHandlePx(25, 0.25), 32);
  // The same zoom on a smaller board (its scale 1) is not close in at all.
  assert.equal(jointHandlePx(1, 1), 12);
  // Nothing sensible to go on: the least.
  assert.equal(jointHandlePx(1, 0), 12);
  assert.equal(jointHandlePx(Number.NaN, 1), 12);
});

test('a line keeps its weight fully zoomed in, and a quarter of it with the whole board in view', () => {
  const px = (zoom, board) => lineWidthAt(8, zoom, board) * zoom;
  for (const board of [0.04, 0.25, 1]) {
    assert.ok(close(px(4, board), 8), 'fully zoomed in');
    assert.ok(close(px(board, board), 2), 'the whole board');
    assert.ok(close(px(board / 4, board), 2), 'no thinner further out');
    // Halfway between, in zoom steps: halfway between.
    assert.ok(close(px(Math.sqrt(4 * board), board), 5));
  }
});

test("joints are a bone apart as the whole board shows, whatever the zoom they're drawn at", () => {
  // 1200 px across, straight, drawn at zoom 1.
  const samples = Array.from({ length: 301 }, (_, i) => ({ x: i * 4, y: 50 }));
  // A board that shows whole at 1:1: bones of 128 px, as drawn.
  const small = drawnJoints(samples, 1, true, 1);
  assert.equal(small.bone, 128);
  // A board of large pictures spread wide (its scale 0.25): bones four
  // times as long, a quarter of the joints.
  const wide = drawnJoints(samples, 1, true, 0.25);
  assert.equal(wide.bone, 512);
  assert.ok(
    wide.joints.length < small.joints.length,
    `${wide.joints.length} < ${small.joints.length}`,
  );
  assert.equal(wide.joints.length, 4);
  // Drawn further out than the whole board: measured as drawn.
  assert.equal(drawnJoints(samples, 0.5, true, 1).bone, 256);
  // No board scale given: as drawn.
  assert.equal(drawnJoints(samples, 1, true).bone, 128);
});

test('smoothing evens out a wobble; off, the path is kept as drawn', () => {
  const corner = [
    ...Array.from({ length: 50 }, (_, i) => ({ x: i * 2, y: 0 })),
    ...Array.from({ length: 50 }, (_, i) => ({ x: 100, y: i * 2 })),
  ];
  const sharp = drawnJoints(corner, 1, false).joints;
  assert.ok(
    sharp.some((joint) => near(joint, { x: 100, y: 0 }, 2.5)),
    'the corner stays a joint',
  );
  const smoothed = drawnJoints(corner, 1, true).joints;
  // The curve through the joints rounds the corner off a little.
  const path = strokePath(smoothed, true, 4);
  assert.ok(distanceToPath({ x: 100, y: 0 }, path) > 0.5);
  assert.ok(distanceToPath({ x: 100, y: 0 }, path) < 12);
});

test('moving its ends bends a line: each joint keeps its place along it and its offset', () => {
  const joints = [
    { x: 0, y: 0 },
    { x: 50, y: 20 },
    { x: 100, y: 0 },
  ];
  // Pulled twice as long: the bend keeps its height.
  const stretched = bend(joints, { x: 0, y: 0 }, { x: 200, y: 0 });
  assert.ok(near(stretched[1], { x: 100, y: 20 }));
  // Turned a quarter: the bend turns with it.
  const turned = bend(joints, { x: 0, y: 0 }, { x: 0, y: 100 });
  assert.ok(near(turned[1], { x: -20, y: 50 }));
  // Joined at both ends to one node: it scales with it (an annotation).
  const scaled = bend(joints, { x: 0, y: 0 }, { x: 200, y: 0 }, true);
  assert.ok(near(scaled[1], { x: 100, y: 40 }));
});

test("a joined end follows its node's box, as the box turns and scales", () => {
  const box = { x: 100, y: 100, width: 200, height: 100, rotation: 0 };
  const anchor = anchorAt({ ...box, id: 'n' }, { x: 300, y: 150 });
  assert.deepEqual(anchor, { id: 'n', u: 1, v: 0.5 });
  const turned = { ...box, rotation: 90 };
  assert.ok(near(boxPoint(turned, anchor.u, anchor.v), { x: 200, y: 250 }));
  const back = pointInBox(turned, { x: 200, y: 250 });
  assert.ok(close(back.u, 1) && close(back.v, 0.5));

  const { stroke, box: lineBox } = made([
    { x: 300, y: 150 },
    { x: 400, y: 150 },
    { x: 500, y: 150 },
  ]);
  const joined = { ...stroke, from: anchor };
  const moved = { ...box, x: 100, y: 200 };
  const pulled = pulledJoints(joined, lineBox, (id) => (id === 'n' ? moved : null));
  assert.ok(near(pulled[0], { x: 300, y: 250 }, 1e-2), 'the joined end went with the node');
  assert.ok(near(pulled[2], { x: 500, y: 150 }, 1e-2), 'the free end stayed');
  // The node gone: nothing pulls.
  const left = pulledJoints(joined, lineBox, () => null);
  assert.ok(near(left[0], { x: 300, y: 150 }, 1e-2));
});

test('pulled past twice a bone, the chain grows joints and stays one chain', () => {
  const joints = [
    { x: 0, y: 0 },
    { x: 60, y: 0 },
    { x: 120, y: 0 },
  ];
  assert.equal(grow(joints, 64, true).length, 3, 'nothing long: nothing added');
  const longer = grow(
    [
      { x: 0, y: 0 },
      { x: 300, y: 0 },
    ],
    64,
    false,
  );
  assert.equal(longer.length, 6);
  assert.ok(near(longer[0], { x: 0, y: 0 }) && near(longer.at(-1), { x: 300, y: 0 }));
  for (let i = 1; i < longer.length; i += 1) assert.ok(span(longer[i - 1], longer[i]) <= 64);

  // A joined node moved far away: the settled line has more joints.
  const { stroke, box } = made(joints);
  const node = { x: 1000, y: -40, width: 40, height: 80, rotation: 0 };
  const joined = { ...stroke, to: { id: 'b', u: 0.5, v: 0.5 } };
  const settled = settledStroke(joined, box, (id) => (id === 'b' ? node : null));
  assert.ok(settled);
  assert.ok(settled.stroke.points.length > joints.length, `${settled.stroke.points.length}`);
  assert.equal(settled.fields.rotation, 0);
  const world = worldJoints(settled.stroke, { ...settled.fields });
  assert.ok(near(world.at(-1), { x: 1020, y: 0 }, 1e-6));
  // Nothing moved: nothing to write.
  assert.equal(
    settledStroke(stroke, box, () => null),
    null,
  );
});

test('dashes and dots break the path; an arrowhead sits on its end', () => {
  const path = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
  ];
  assert.equal(dashes(path, 'solid', 4).length, 1);
  const dashed = dashes(path, 'dashed', 4);
  assert.ok(dashed.length >= 4, `${dashed.length} dashes`);
  for (const piece of dashed) assert.ok(span(piece[0], piece.at(-1)) <= 12 + 1e-6);
  const dots = dashes(path, 'dotted', 4);
  assert.ok(dots.length >= 10, `${dots.length} dots`);
  const head = arrowHead(path, 4);
  assert.ok(near(head.tip, { x: 100, y: 0 }));
  assert.ok(head.left.x < 100 && head.right.x < 100 && head.left.y > 0 && head.right.y < 0);
});

test('a copied line joins the copies of its nodes, and lets go of the rest', () => {
  const metadata = {
    opacity: 0.5,
    stroke: { points: [], from: { id: 'a', u: 0, v: 0 }, to: { id: 'b', u: 1, v: 1 } },
  };
  const copied = rejoinCopy(metadata, new Map([['a', 'a2']]));
  assert.deepEqual(copied.stroke.from, { id: 'a2', u: 0, v: 0 });
  assert.equal('to' in copied.stroke, false);
  assert.equal(copied.opacity, 0.5);
  assert.equal(metadata.stroke.to.id, 'b', 'the original is untouched');
  assert.deepEqual(rejoinCopy({ x: 1 }, new Map()), { x: 1 });
});

test('a line joined to two nodes is drawn between their edges, a gap outside each', () => {
  const a = { x: 0, y: 0, width: 100, height: 100, rotation: 0 };
  const b = { x: 300, y: 0, width: 100, height: 100, rotation: 0 };
  const path = [
    { x: 50, y: 50 },
    { x: 200, y: 50 },
    { x: 350, y: 50 },
  ];
  const gap = endGap(4);
  const clipped = clippedPath(path, a, b, gap);
  assert.ok(near(clipped[0], { x: 100 + gap, y: 50 }, 1e-4), JSON.stringify(clipped[0]));
  assert.ok(near(clipped.at(-1), { x: 300 - gap, y: 50 }, 1e-4), JSON.stringify(clipped.at(-1)));
  assert.ok(near(clipped[1], { x: 200, y: 50 }), 'the joints between are kept');
  // A turned node: stopped at its turned edge (a diamond's corner here).
  const diamond = { ...b, rotation: 45 };
  const corner = 350 - 50 * Math.SQRT2;
  assert.ok(close(clippedPath(path, null, diamond, 0).at(-1).x, corner, 1e-3));
  // Free ends, or boxes that leave nothing between them: the whole path.
  assert.deepEqual(clippedPath(path, null, null, gap), path);
  const overlapping = { x: 0, y: 0, width: 400, height: 100, rotation: 0 };
  assert.deepEqual(clippedPath(path, overlapping, overlapping, gap), path);
});

test('an arrow stops short of its node; a mark on one node is not cut at all', () => {
  const boxes = {
    a: { x: 0, y: 0, width: 100, height: 100, rotation: 0 },
    b: { x: 300, y: 0, width: 100, height: 100, rotation: 0 },
  };
  const boxOf = (id) => boxes[id] ?? null;
  const joints = [
    { x: 50, y: 50 },
    { x: 350, y: 50 },
  ];
  const style = { smooth: true, width: 4 };
  const between = strokeClip(
    { from: { id: 'a', u: 0.5, v: 0.5 }, to: { id: 'b', u: 0.5, v: 0.5 } },
    boxOf,
  );
  const drawn = visiblePath(joints, style, between);
  assert.ok(drawn[0].x > 100 && drawn.at(-1).x < 300, 'clear of both nodes');
  // An arrowhead's tip is the drawn end: outside the node it points at.
  assert.ok(arrowHead(drawn, 4).tip.x < 300);
  assert.equal(
    strokeClip({ from: { id: 'a', u: 0.2, v: 0.2 }, to: { id: 'a', u: 0.8, v: 0.8 } }, boxOf),
    null,
  );
  assert.equal(strokeClip({ from: null, to: null }, boxOf), null);
  // Its handles: the ends where it is drawn to; none on the part inside a node.
  const chain = [
    { x: 50, y: 50 },
    { x: 80, y: 50 },
    { x: 200, y: 50 },
    { x: 350, y: 50 },
  ];
  const handles = jointHandles(chain, { smooth: false, width: 4 }, between);
  assert.ok(near(handles[0], { x: 100 + endGap(4), y: 50 }, 1e-4));
  assert.equal(handles[1], null, 'inside A: not drawn, no handle');
  assert.ok(near(handles[2], chain[2]));
  assert.ok(near(handles[3], { x: 300 - endGap(4), y: 50 }, 1e-4));
  assert.deepEqual(jointHandles(chain, { smooth: false, width: 4 }, null), chain);
});

test('a line moved on its own lets go of the nodes left behind, and joins where it is put', () => {
  const { stroke, box } = made(
    [
      { x: 50, y: 50 },
      { x: 350, y: 50 },
    ],
    { from: { id: 'a', u: 0.5, v: 0.5 }, to: { id: 'b', u: 0.5, v: 0.5 } },
  );
  // While moved alone, both ends go with it; moved with B, it keeps B.
  const alone = loosened(stroke, new Set([]));
  assert.equal(alone.from, null);
  assert.equal(alone.to, null);
  const withB = loosened(stroke, new Set(['b']));
  assert.equal(withB.from, null);
  assert.deepEqual(withB.to, stroke.to);
  assert.equal(loosened(stroke, new Set(['a', 'b'])), stroke, 'nothing let go');

  // Put down 1000 px lower: the start on C, the end on nothing.
  const c = { id: 'c', x: 0, y: 1000, width: 200, height: 200, rotation: 0 };
  const under = (point) =>
    point.x >= 0 && point.x <= 200 && point.y >= 1000 && point.y <= 1200 ? c : null;
  const placed = { ...box, y: box.y + 1000 };
  const put = rejoined(stroke, placed, new Set([]), under);
  assert.equal(put.from.id, 'c');
  assert.ok(near(boxPoint(c, put.from.u, put.from.v), { x: 50, y: 1050 }, 1e-6));
  assert.equal(put.to, null, 'over nothing: free');
  // Moved together with B: the end keeps B whatever is under it.
  const together = rejoined(stroke, placed, new Set(['b']), under);
  assert.deepEqual(together.to, stroke.to);
  // Put back where it was, over the same nodes: the same joins, the same line.
  const boxes = {
    a: { id: 'a', x: 0, y: 0, width: 100, height: 100, rotation: 0 },
    b: { id: 'b', x: 300, y: 0, width: 100, height: 100, rotation: 0 },
  };
  const at = (point) =>
    Object.values(boxes).find((candidate) => {
      const { u, v } = pointInBox(candidate, point);
      return u >= 0 && u <= 1 && v >= 0 && v <= 1;
    }) ?? null;
  assert.equal(rejoined(stroke, box, new Set([]), at), stroke);
});
