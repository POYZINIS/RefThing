import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBoardItem } from '../src/color/items.ts';
import {
  cableCurve,
  cables,
  canConnect,
  FOCUS_ROOM,
  graphSignature,
  isPluginFileName,
  LIVE_ZOOM,
  PORT_INSET,
  pluginChoices,
  pluginsInFile,
  portAt,
  portPoint,
  retargetCable,
  terminals,
  usableAt,
  VST_CARD,
  VST_HEADER,
  vstBodyRect,
  vstBoxFor,
  vstFace,
  vstFocus,
  vstInfo,
  vstMetadata,
  vstPorts,
  vstSize,
  vstStatusLine,
  vstTarget,
  vstUnit,
  vstView,
  wouldLoop,
} from '../src/vst/items.ts';
import { intersect, mergeCells } from '../src/vst/overlap.ts';

const card = (extra = {}) => ({ x: 100, y: 50, ...VST_CARD, rotation: 0, ...extra });
const node = (id, to = null, kind = 'effect') => ({
  id,
  to,
  input: kind === 'effect',
  output: true,
});
const item = (id, uid, to, extra = {}) => ({
  id,
  type: 'vst',
  metadata: { vst: { uid, name: uid }, ...(to ? { vst_to: to } : {}), ...extra },
});

test('a plugin item names its plugin by scan id, never by anything else', () => {
  assert.deepEqual(
    vstInfo({
      vst: { uid: 'VST3-6e1cebf4', name: ' Vital ', vendor: 'Vital Audio', instrument: true },
    }),
    { uid: 'VST3-6e1cebf4', name: 'Vital', vendor: 'Vital Audio', instrument: true },
  );
  // Missing words fall back; only `true` makes an instrument.
  assert.deepEqual(vstInfo({ vst: { uid: 'VST3-1', instrument: 'yes' } }), {
    uid: 'VST3-1',
    name: 'Plugin',
    vendor: '',
    instrument: false,
  });
  for (const uid of ['', 'C:\\Plugins\\Bad.vst3', '../x', 'a b', 'x'.repeat(97), 7, null]) {
    assert.equal(vstInfo({ vst: { uid, name: 'Bad' } }), null, `uid ${String(uid)}`);
  }
  assert.equal(vstInfo({}), null);
  assert.equal(vstInfo({ vst: 'VST3-1' }), null);
  assert.equal(vstTarget({ vst_to: 'b' }), 'b');
  assert.equal(vstTarget({ vst_to: null }), null);
  assert.equal(vstTarget({ vst_to: 4 }), null);
  assert.equal(vstTarget({}), null);
});

test('plugin items are board items, sized to the camera', () => {
  assert.ok(isBoardItem({ blob_hash: null, type: 'vst' }));
  assert.deepEqual(vstSize(1), VST_CARD);
  assert.deepEqual(vstSize(0.5), { width: VST_CARD.width * 2, height: VST_CARD.height * 2 });
  assert.deepEqual(vstSize(0), VST_CARD, 'a zero zoom never divides');
  const plugin = { uid: 'VST3-1', name: 'Echo', vendor: 'Acme', instrument: false };
  assert.deepEqual(vstInfo(vstMetadata(plugin)), plugin, 'new metadata reads back');
});

test('instruments have an output; effects an input and an output', () => {
  assert.deepEqual(vstPorts(true), { input: false, output: true });
  assert.deepEqual(vstPorts(false), { input: true, output: true });
  // Not loaded: the status changes nothing.
  assert.deepEqual(vstPorts(false, { status: 'missing', inputs: 0, outputs: 0 }), {
    input: true,
    output: true,
  });
  // Loaded: the plugin's own word.
  assert.deepEqual(vstPorts(false, { status: 'loaded', instrument: true, inputs: 2, outputs: 2 }), {
    input: false,
    output: true,
  });
  assert.deepEqual(vstPorts(false, { status: 'loaded', inputs: 0, outputs: 2 }), {
    input: false,
    output: true,
  });
  assert.deepEqual(vstPorts(false, { status: 'loaded', inputs: 2, outputs: 0 }), {
    input: true,
    output: false,
  });
});

test('ports sit inside the card ends and scale with it', () => {
  const box = card();
  assert.deepEqual(portPoint(box, 'in'), { x: 100 + PORT_INSET, y: 50 + VST_CARD.height / 2 });
  assert.deepEqual(portPoint(box, 'out'), {
    x: 100 + VST_CARD.width - PORT_INSET,
    y: 50 + VST_CARD.height / 2,
  });
  const both = { input: true, output: true };
  assert.equal(portAt(box, both, portPoint(box, 'in')), 'in');
  assert.equal(portAt(box, both, portPoint(box, 'out')), 'out');
  assert.equal(portAt(box, both, { x: 100 + VST_CARD.width / 2, y: 92 }), null, 'the middle');
  assert.equal(portAt(box, { input: false, output: true }, portPoint(box, 'in')), null);
  // Twice the size: the ports are twice as far in, and reach twice as far.
  const big = card({ width: VST_CARD.width * 2, height: VST_CARD.height * 2 });
  assert.equal(portPoint(big, 'in').x, 100 + PORT_INSET * 2);
  assert.equal(portAt(big, both, { x: 100 + PORT_INSET * 2 + 20, y: 50 + VST_CARD.height }), 'in');
  assert.equal(portAt(box, both, { x: 100 + PORT_INSET + 20, y: 50 + VST_CARD.height / 2 }), null);
  // Turned a quarter: the output is at the bottom.
  const turned = portPoint(card({ rotation: 90 }), 'out');
  assert.ok(Math.abs(turned.x - (100 + VST_CARD.width / 2)) < 1e-9);
  assert.ok(turned.y > 50 + VST_CARD.height);
  // However narrow, the ends never cross.
  const narrow = card({ width: 10 });
  assert.ok(portPoint(narrow, 'in').x < portPoint(narrow, 'out').x);
});

test('the size of a plugin’s editor is two plain numbers or nothing', () => {
  assert.deepEqual(vstView({ vst_view: { w: 920, h: 540 } }), { w: 920, h: 540 });
  assert.deepEqual(vstView({ vst_view: { w: 920.4, h: 539.6 } }), { w: 920, h: 540 });
  assert.equal(vstView({}), null);
  assert.equal(vstView({ vst_view: 'big' }), null);
  assert.equal(vstView({ vst_view: { w: 0, h: 540 } }), null);
  assert.equal(vstView({ vst_view: { w: 920, h: Number.NaN } }), null);
  assert.equal(vstView({ vst_view: { w: 920, h: 1e9 } }), null);
  assert.equal(vstView({ vst_view: { w: '920', h: 540 } }), null);
});

test('a node is a card until its editor’s size is known, then a strip over the editor', () => {
  assert.deepEqual(vstFace(null), { ...VST_CARD, header: VST_CARD.height, body: null });
  assert.deepEqual(vstFace({ w: 920, h: 540 }), {
    width: 920,
    height: VST_HEADER + 540,
    header: VST_HEADER,
    body: { x: 0, y: VST_HEADER, width: 920, height: 540 },
  });
  // An editor narrower than the card sits in the middle of it.
  const small = vstFace({ w: 100, h: 60 });
  assert.equal(small.width, VST_CARD.width);
  assert.deepEqual(small.body, { x: 60, y: VST_HEADER, width: 100, height: 60 });
  // The strip is whole device pixels at the usual screen scales, so the
  // editor's picture starts on one.
  for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
    assert.ok(Number.isInteger(VST_HEADER * scale), `at ${scale}`);
  }
});

test('over an editor the ports sit at the ends of the strip', () => {
  const view = { w: 920, h: 540 };
  // Half size: a card px is half a world unit.
  const box = {
    x: 100,
    y: 50,
    width: 460,
    height: (VST_HEADER + 540) / 2,
    rotation: 0,
    vst: { view },
  };
  assert.equal(vstUnit(box), 0.5);
  assert.deepEqual(portPoint(box, 'in'), { x: 100 + PORT_INSET / 2, y: 50 + VST_HEADER / 4 });
  assert.deepEqual(portPoint(box, 'out'), {
    x: 100 + 460 - PORT_INSET / 2,
    y: 50 + VST_HEADER / 4,
  });
  const both = { input: true, output: true };
  assert.equal(portAt(box, both, portPoint(box, 'out')), 'out');
  assert.equal(portAt(box, both, { x: 100 + PORT_INSET / 2, y: 50 + 200 }), null, 'on the editor');
  assert.deepEqual(vstBodyRect(box), { x: 100, y: 50 + VST_HEADER / 2, width: 460, height: 270 });
  assert.equal(vstBodyRect(card()), null);
});

test('a node takes the shape of its editor and keeps its scale', () => {
  const view = { w: 920, h: 540 };
  const close = (actual, expected) => {
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(actual[key] - expected[key]) < 1e-6, `${key}: ${actual[key]}`);
    }
  };
  // A card at double size grows about its centre into the editor's shape.
  const doubled = { x: 0, y: 0, width: VST_CARD.width * 2, height: VST_CARD.height * 2 };
  const grown = vstBoxFor(doubled, null, view);
  close(grown, {
    x: VST_CARD.width - 920,
    y: VST_CARD.height - (VST_HEADER + 540),
    width: 920 * 2,
    height: (VST_HEADER + 540) * 2,
  });
  // Already that shape: nothing to do.
  assert.equal(vstBoxFor(grown, view, view), null);
  // The plugin made its editor larger: the top-left corner stays put.
  close(vstBoxFor(grown, view, { w: 1000, h: 600 }), {
    x: grown.x,
    y: grown.y,
    width: 2000,
    height: (VST_HEADER + 600) * 2,
  });
  // An undo brought the bare card back though the size is known: it grows again.
  close(vstBoxFor(doubled, view, view), grown);
  // Pulled out of shape: its width stays, its height follows.
  close(vstBoxFor({ x: 5, y: 6, width: 460, height: 900 }, view, view), {
    x: 5,
    y: 6,
    width: 460,
    height: (VST_HEADER + 540) / 2,
  });
});

test('a dropped plugin file is the installed plugin of that file name', () => {
  assert.equal(isPluginFileName('Vital.vst3'), true);
  assert.equal(isPluginFileName('VITAL.VST3 '), true);
  assert.equal(isPluginFileName('Vital.vst3.zip'), false);
  assert.equal(isPluginFileName('song.wav'), false);
  const plugin = (uid, name, file, instrument = false) => ({
    uid,
    name,
    vendor: '',
    instrument,
    file,
  });
  const installed = [
    plugin('a', 'Echo', 'Suite.vst3'),
    plugin('b', 'Synth', 'Suite.vst3', true),
    plugin('b', 'Synth', 'Suite.vst3', true), // the same plugin, installed twice
    plugin('c', 'Vital', 'Vital.vst3', true),
    { uid: 'd', name: 'Old', vendor: '', instrument: false }, // a list from an older host
  ];
  assert.deepEqual(
    pluginsInFile(installed, 'vital.VST3').map((found) => found.uid),
    ['c'],
  );
  // Several in one file: each once, instruments first.
  assert.deepEqual(
    pluginsInFile(installed, 'Suite.vst3').map((found) => found.uid),
    ['b', 'a'],
  );
  assert.deepEqual(pluginsInFile(installed, 'Missing.vst3'), []);
  assert.deepEqual(pluginsInFile(installed, ''), []);
});

test('what lies over an editor becomes a few rectangles', () => {
  const grid = [
    [true, true, false, false],
    [true, true, false, true],
    [false, false, false, true],
  ];
  assert.deepEqual(mergeCells(grid, 10, { x: 100, y: 200 }), [
    { x: 100, y: 200, width: 20, height: 20 },
    { x: 130, y: 210, width: 10, height: 20 },
  ]);
  // Grown all round, so an edge between two points is inside.
  assert.deepEqual(mergeCells([[true]], 10, { x: 0, y: 0 }, 5), [
    { x: -5, y: -5, width: 20, height: 20 },
  ]);
  assert.deepEqual(mergeCells([[false, false]], 10, { x: 0, y: 0 }), []);
  assert.deepEqual(
    intersect({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 6, width: 10, height: 10 }),
    { x: 5, y: 6, width: 5, height: 4 },
  );
  assert.equal(
    intersect({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 5, height: 5 }),
    null,
  );
});

test('cables carry sound only into a plugin that can take it', () => {
  const nodes = [
    node('synth', 'echo', 'instrument'),
    node('echo', 'verb'),
    node('verb'),
    node('lost', 'gone'),
    node('self', 'self'),
    node('into-synth', 'synth'),
    { id: 'mute', to: 'verb', input: true, output: false },
  ];
  assert.deepEqual(cables(nodes), [
    { from: 'synth', to: 'echo' },
    { from: 'echo', to: 'verb' },
  ]);
});

test('a cable may not feed a plugin its own output', () => {
  const nodes = [node('a', 'b'), node('b', 'c'), node('c'), node('synth', null, 'instrument')];
  assert.ok(wouldLoop(nodes, 'c', 'a'));
  assert.ok(wouldLoop(nodes, 'b', 'a'));
  assert.ok(!wouldLoop(nodes, 'a', 'c'));
  assert.ok(canConnect(nodes, 'a', 'c'), 'skipping one is fine');
  assert.ok(canConnect(nodes, 'synth', 'a'));
  assert.ok(!canConnect(nodes, 'c', 'a'), 'a loop');
  assert.ok(!canConnect(nodes, 'a', 'a'), 'itself');
  assert.ok(!canConnect(nodes, 'a', 'synth'), 'an instrument takes nothing in');
  assert.ok(!canConnect(nodes, 'a', 'nowhere'));
  assert.ok(!canConnect(nodes, 'nowhere', 'a'));
  // An output's own cable is the one being moved: re-plugging is allowed.
  assert.ok(canConnect(nodes, 'a', 'b'), 'where it already goes');
  assert.ok(!canConnect(nodes, 'b', 'a'), 'still a loop through a');
  // Rings already in the data never hang the walk.
  const ring = [node('x', 'y'), node('y', 'x'), node('z')];
  assert.ok(!wouldLoop(ring, 'z', 'x'));
  assert.ok(canConnect(ring, 'x', 'z'));
});

test('the add menu lists each plugin once, under a label of its own', () => {
  const plugin = (uid, name, vendor, instrument = true) => ({ uid, name, vendor, instrument });
  const choices = pluginChoices(
    [
      plugin('VST3-2', 'Vital', 'Vital Audio'),
      plugin('VST3-1', 'Keys', 'Acme'),
      plugin('VST3-1', 'Keys', 'Acme'), // installed in two folders
      plugin('VST3-3', 'Keys', 'Other'),
      plugin('VST3-4', 'Twin', ''),
      plugin('VST3-5', 'Twin', ''),
      plugin('VST3-9', 'Echo', 'Acme', false),
    ],
    true,
  );
  assert.deepEqual(
    choices.map((choice) => [choice.label, choice.plugin.uid]),
    [
      ['Keys (Acme)', 'VST3-1'],
      ['Keys (Other)', 'VST3-3'],
      ['Twin', 'VST3-4'],
      ['Twin 2', 'VST3-5'],
      ['Vital', 'VST3-2'],
    ],
  );
  assert.deepEqual(
    pluginChoices([plugin('VST3-9', 'Echo', 'Acme', false)], false).map((c) => c.label),
    ['Echo'],
  );
});

test('whatever is not cabled into a loaded plugin plays to the device', () => {
  const nodes = [node('synth', 'echo', 'instrument'), node('echo', 'verb'), node('verb')];
  assert.deepEqual([...terminals(nodes, new Set(['synth', 'echo', 'verb']))], ['verb']);
  // The reverb isn't loaded: the echo is the end of the chain.
  assert.deepEqual([...terminals(nodes, new Set(['synth', 'echo']))], ['echo']);
  assert.deepEqual([...terminals(nodes, new Set())], []);
  // Two chains play together.
  const two = [node('a', null, 'instrument'), node('b', null, 'instrument')];
  assert.deepEqual([...terminals(two, new Set(['a', 'b']))].sort(), ['a', 'b']);
});

test('the graph signature changes only when the host must be told', () => {
  const base = [item('b', 'VST3-2', null), item('a', 'VST3-1', 'b')];
  const signature = graphSignature(base);
  assert.equal(signature, 'a:VST3-1>b|b:VST3-2>');
  assert.equal(graphSignature([...base].reverse()), signature, 'order of items');
  assert.equal(
    graphSignature([
      item('b', 'VST3-2', null, { vst_state: 'f'.repeat(64), opacity: 0.5 }),
      { ...item('a', 'VST3-1', 'b'), x: 400 },
    ]),
    signature,
    'saved settings and geometry',
  );
  assert.notEqual(
    graphSignature([item('b', 'VST3-2', null), item('a', 'VST3-1', null)]),
    signature,
  );
  assert.notEqual(graphSignature([item('a', 'VST3-1', 'b')]), signature);
  assert.equal(graphSignature([{ id: 'i', type: 'image', metadata: {} }]), '');
  assert.equal(graphSignature([]), '');
});

test('a cable bows out level from both ends', () => {
  const { c1, c2 } = cableCurve({ x: 0, y: 0 }, { x: 200, y: 80 }, 30);
  assert.deepEqual(c1, { x: 100, y: 0 });
  assert.deepEqual(c2, { x: 100, y: 80 });
  // Backwards, or short: still at least the slack.
  const back = cableCurve({ x: 200, y: 0 }, { x: 190, y: 40 }, 30);
  assert.deepEqual(back.c1, { x: 230, y: 0 });
  assert.deepEqual(back.c2, { x: 160, y: 40 });
});

test('a copied cable follows its copy, else stays, else goes', () => {
  const metadata = { vst: { uid: 'VST3-1' }, vst_to: 'b' };
  const onBoard = (id) => id === 'b';
  assert.deepEqual(retargetCable(metadata, new Map([['b', 'b2']]), onBoard), {
    vst: { uid: 'VST3-1' },
    vst_to: 'b2',
  });
  assert.equal(retargetCable(metadata, new Map(), onBoard), metadata, 'target still here');
  assert.deepEqual(
    retargetCable(metadata, new Map(), () => false),
    { vst: { uid: 'VST3-1' } },
  );
  const plain = { vst: { uid: 'VST3-1' } };
  assert.equal(retargetCable(plain, new Map([['b', 'b2']]), onBoard), plain);
});

test('a card says what became of its plugin', () => {
  assert.deepEqual(vstStatusLine(undefined, false, true), { text: 'Loading…', tone: 'idle' });
  assert.deepEqual(vstStatusLine(undefined, false, false), { text: 'Not loaded', tone: 'idle' });
  const loaded = { id: 'a', status: 'loaded' };
  assert.deepEqual(vstStatusLine(loaded, true, false), { text: 'Playing to output', tone: 'on' });
  assert.deepEqual(vstStatusLine(loaded, false, false), { text: 'Loaded', tone: 'on' });
  assert.equal(vstStatusLine({ id: 'a', status: 'missing' }, false, false).tone, 'off');
  assert.equal(
    vstStatusLine({ id: 'a', status: 'failed', error: 'no audio outputs' }, false, false).text,
    'Can’t load · no audio outputs',
  );
  for (const status of ['failed', 'over_limit', 'crashed', 'stopped', 'unavailable']) {
    assert.ok(vstStatusLine({ id: 'a', status }, false, false).text, status);
  }
});

test('an editor is live where its plugin can draw it the size it shows', () => {
  // Its own size, give or take the rounding of a pixel: always.
  assert.ok(usableAt(1380, 1380, false));
  assert.ok(usableAt(1381, 1380, true));
  assert.ok(!usableAt(1383, 1380, true), 'a plugin that keeps its own size, shown at another');
  // Asked to draw larger or smaller, within what a plugin can be asked.
  assert.ok(usableAt(1380 * LIVE_ZOOM.min, 1380, false));
  assert.ok(usableAt(1380 * LIVE_ZOOM.max, 1380, false));
  assert.ok(!usableAt(1380 * LIVE_ZOOM.min - 2, 1380, false), 'too small to use');
  assert.ok(!usableAt(1380 * LIVE_ZOOM.max + 2, 1380, false), 'more than a plugin is asked for');
  // Nothing to show, or nothing known of it.
  assert.ok(!usableAt(0, 1380, false));
  assert.ok(!usableAt(1380, 0, false));
});

// Where a camera puts a node on screen (CSS px, in the board's view).
const onScreen = (box, camera) => ({
  left: camera.x + box.x * camera.zoom,
  top: camera.y + box.y * camera.zoom,
  right: camera.x + (box.x + box.width) * camera.zoom,
  bottom: camera.y + (box.y + box.height) * camera.zoom,
});
const inTheRoom = (box, camera, view) => {
  const at = onScreen(box, camera);
  const slack = 1; // the corner is put on a whole device pixel
  assert.ok(at.left >= FOCUS_ROOM.side - slack, `left ${at.left}`);
  assert.ok(at.top >= FOCUS_ROOM.top - slack, `top ${at.top}`);
  assert.ok(at.right <= view.width - FOCUS_ROOM.side + slack, `right ${at.right}`);
  assert.ok(at.bottom <= view.height - FOCUS_ROOM.bottom + slack, `bottom ${at.bottom}`);
};
// A node the shape of a 920x540 editor, a card px `unit` world units.
const pluginNode = (unit = 1, at = { x: 300, y: -120 }) => {
  const view = { w: 920, h: 540 };
  const face = vstFace(view);
  return {
    ...at,
    width: face.width * unit,
    height: face.height * unit,
    rotation: 0,
    vst: { view },
  };
};

test('the camera on a plugin shows its whole node, as large as the window lets it', () => {
  const box = pluginNode();
  const editor = { w: 920, h: 540, scale: 1, fixed: false };
  // A wide window: the height is what holds it.
  const wide = { width: 2400, height: 900 };
  const inWide = vstFocus(box, editor, wide, 1);
  inTheRoom(box, inWide, wide);
  const tall = wide.height - FOCUS_ROOM.top - FOCUS_ROOM.bottom;
  assert.ok(Math.abs(box.height * inWide.zoom - tall) < 1e-6, 'fills the height there is');
  assert.ok(inWide.live);
  // A narrow one: the width does.
  const narrow = { width: 700, height: 1400 };
  const inNarrow = vstFocus(box, editor, narrow, 1);
  inTheRoom(box, inNarrow, narrow);
  assert.ok(Math.abs(box.width * inNarrow.zoom - (narrow.width - FOCUS_ROOM.side * 2)) < 1e-6);
  assert.ok(inNarrow.live);
  // In the middle of the room, across.
  const at = onScreen(box, inWide);
  assert.ok(Math.abs(at.left + at.right - wide.width) <= 2, 'centred');
  // Whatever scale the node has on the board, it is the same on screen.
  const half = pluginNode(0.5);
  const inHalf = vstFocus(half, editor, wide, 1);
  assert.ok(Math.abs(inHalf.zoom - inWide.zoom * 2) < 1e-6);
  inTheRoom(half, inHalf, wide);
});

test('the camera on a plugin never asks more of it than it can draw', () => {
  const box = pluginNode();
  const editor = { w: 920, h: 540, scale: 1.5, fixed: false };
  // A window far larger than the plugin can fill: as large as it draws.
  const huge = { width: 8000, height: 6000 };
  const camera = vstFocus(box, editor, huge, 1.5);
  assert.ok(camera.zoom < LIVE_ZOOM.max && camera.zoom > LIVE_ZOOM.max - 0.1, `${camera.zoom}`);
  assert.ok(camera.live);
  inTheRoom(box, camera, huge);
  // A window too small for it to be used in: still framed whole, not live.
  const tiny = { width: 300, height: 260 };
  const small = vstFocus(box, editor, tiny, 1.5);
  inTheRoom(box, small, tiny);
  assert.ok(!small.live);
  // The camera's own limits hold.
  const clamped = vstFocus(box, editor, huge, 1.5, (zoom) => Math.min(zoom, 2));
  assert.equal(clamped.zoom, 2);
});

test('a plugin that only draws at its own size is framed at that size when it fits', () => {
  const box = pluginNode(0.5);
  const editor = { w: 920, h: 540, scale: 1.5, fixed: true };
  const view = { width: 1600, height: 1000, left: 0.4, top: 37.3 };
  const camera = vstFocus(box, editor, view, 1.5);
  const body = vstBodyRect(box);
  // An editor px is a screen px.
  assert.ok(Math.abs(body.width * camera.zoom * 1.5 - 920 * 1.5) < 1e-6);
  assert.ok(camera.live);
  inTheRoom(box, camera, view);
  // Its corner is on a whole device pixel of the window.
  for (const [origin, at, moved] of [
    [view.left, body.x, camera.x],
    [view.top, body.y, camera.y],
  ]) {
    const device = (origin + moved + at * camera.zoom) * 1.5;
    assert.ok(Math.abs(device - Math.round(device)) < 1e-6, `${device}`);
  }
  // Too large for the window: shown whole all the same, as a picture.
  const cramped = { width: 800, height: 500 };
  const shrunk = vstFocus(box, editor, cramped, 1.5);
  inTheRoom(box, shrunk, cramped);
  assert.ok(!shrunk.live);
});

test('a plugin whose editor is not known yet is framed as its card', () => {
  const box = card();
  const view = { width: 1200, height: 800 };
  const camera = vstFocus(box, null, view, 1);
  inTheRoom(box, camera, view);
  assert.ok(!camera.live);
  // No room at all: no camera.
  assert.equal(vstFocus(box, null, { width: 40, height: 800 }, 1), null);
  assert.equal(vstFocus(box, null, { width: 1200, height: 60 }, 1), null);
});
