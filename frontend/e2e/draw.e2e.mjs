/**
 * Drawing on the board: the draw tool (its button, or P) draws lines with
 * real pointer input — smoothed by default, laid out in joints, joined to the
 * nodes they were drawn from and to. Moved nodes take the line's ends with
 * them (one undo step with the move), a stretched line grows joints, and the
 * line's look is changed afterwards from its menu. Between two plugins the
 * same stroke is a cable; Shift draws the line instead.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  BASE_URL,
  drag,
  launch,
  nodeCenter,
  openBoard,
  pixel,
  seedBoard,
  settle,
  state,
  worldToClient,
} from './harness.mjs';

let session;
before(async () => {
  session = await launch();
});
after(async () => {
  await session.browser.close();
  assert.deepEqual(session.errors, [], 'page threw');
});

const nodes = async (page) => (await state(page)).nodes;
const node = async (page, id) => (await nodes(page)).find((candidate) => candidate.id === id);
const strokes = async (page) => (await nodes(page)).filter((n) => n.kind === 'stroke');
const looksLike = (actual, expected) =>
  actual.every((channel, index) => Math.abs(channel - expected[index]) < 40);

/** A line's joints in world px (its points are fractions of its box). */
const worldJoints = (line) =>
  line.stroke.points.map((point) => ({
    x: line.x + point.x * line.width,
    y: line.y + point.y * line.height,
  }));

/** A wobbly hand-drawn path between two screen points. */
function wobbly(from, to, steps = 24, wobble = 3) {
  return Array.from({ length: steps }, (_, index) => {
    const t = (index + 1) / steps;
    return {
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t + (index < steps - 1 ? Math.sin(index * 1.7) * wobble : 0),
    };
  });
}

const draw = (page, from, to, modifiers = []) =>
  drag(page, { from, samples: wobbly(from, to), modifiers });

/** Put a plugin item on the board the way the app does (a `restore_item`). */
async function addPlugin(request, boardId, { name, x, y }) {
  const board = await (await request.get(`${BASE_URL}/api/boards/${boardId}`)).json();
  const id = crypto.randomUUID();
  const response = await request.post(`${BASE_URL}/api/boards/${boardId}/items/batch`, {
    data: {
      base_seq: board.seq,
      client_id: 'e2e-seed',
      ops: [
        {
          kind: 'restore_item',
          op_id: crypto.randomUUID(),
          tag_ids: [],
          item: {
            id,
            board_id: boardId,
            type: 'vst',
            blob_hash: null,
            x,
            y,
            width: 220,
            height: 84,
            rotation: 0,
            z_index: 10,
            group_id: null,
            metadata: { vst: { uid: `VST3-e2e${name}`, name, vendor: 'E2E', instrument: false } },
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        },
      ],
    },
  });
  assert.equal(response.status(), 200, `seed ${name}`);
  return id;
}

test('a line drawn between two nodes stays joined to them, and is restyled after', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [
      { name: 'a.png', x: -360, y: -80, width: 160, height: 160, color: [200, 60, 60] },
      { name: 'b.png', x: 200, y: -80, width: 160, height: 160, color: [60, 160, 90] },
    ],
  });
  await openBoard(page, seeded);
  const a = seeded.ids['a.png'];
  const b = seeded.ids['b.png'];

  // Room to stretch the line later (past twice its bones' length — they
  // are laid 128 screen px apart as it's drawn): the camera a way out.
  await page.mouse.move(700, 450);
  for (let notch = 0; notch < 4; notch += 1) await page.mouse.wheel(0, 100);
  await page.waitForTimeout(500);

  // P turns the tool on: its options come up.
  await page.keyboard.press('p');
  const toolbar = page.getByRole('toolbar', { name: 'Draw' });
  await toolbar.waitFor();
  assert.equal(
    await page.getByRole('button', { name: 'Draw', exact: true }).getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(
    await toolbar.getByRole('button', { name: 'Smooth' }).getAttribute('aria-pressed'),
    'true',
  );

  // A wobbly stroke from A to B: one smoothed line with joints, joined at both ends.
  const before = (await state(page)).undoDepth;
  await draw(page, await nodeCenter(page, a), await nodeCenter(page, b));
  const [line] = await strokes(page);
  assert.ok(line, 'a line');
  assert.equal(line.stroke.from?.id, a, 'joined to A');
  assert.equal(line.stroke.to?.id, b, 'joined to B');
  assert.ok(line.stroke.points.length >= 3, `joints along it (${line.stroke.points.length})`);
  assert.equal(line.stroke.smooth, true);
  assert.equal((await state(page)).undoDepth, before + 1, 'one undo step');
  // Smoothed straight: every joint on the line between the two centres.
  const drawn = worldJoints(line);
  const ys = drawn.map((joint) => joint.y);
  assert.ok(Math.max(...ys) - Math.min(...ys) < 2, `straightened (${ys.join(', ')})`);
  // Drawn where it is: a line pixel isn't the board behind it.
  const middle = await worldToClient(page, { x: (drawn[0].x + drawn.at(-1).x) / 2, y: 0 });
  await settle(page);
  const ink = await pixel(page, middle);
  const board = await pixel(page, { x: middle.x, y: middle.y + 40 });
  assert.ok(
    ink.reduce((sum, channel, index) => sum + Math.abs(channel - board[index]), 0) > 60,
    `painted (${ink} on ${board})`,
  );

  // Its thickness is in screen px: medium, with the whole board in view, 1.
  for (const [off, painted] of [
    [0, true],
    [4, false],
  ]) {
    const at = await pixel(page, { x: middle.x, y: middle.y + off });
    const drawnOn = at.reduce((sum, c, index) => sum + Math.abs(c - board[index]), 0) > 60;
    assert.equal(drawnOn, painted, `${off} px off its middle (${at})`);
  }

  // It stops short of the nodes: along it, inside A and B, is A and B.
  for (const [x, color] of [
    [-240, [200, 60, 60]],
    [240, [60, 160, 90]],
  ]) {
    const inside = await pixel(page, await worldToClient(page, { x, y: 0 }));
    assert.ok(looksLike(inside, color), `not over the node (${inside} at x ${x})`);
  }

  // Escape puts the tool away.
  await page.keyboard.press('Escape');
  await toolbar.waitFor({ state: 'detached' });
  // A press inside B, where the line would run, is on B.
  const onB = await worldToClient(page, { x: 240, y: 0 });
  await page.mouse.click(onB.x, onB.y);
  assert.deepEqual((await state(page)).selection, [b], 'the part not drawn takes no press');
  await page.mouse.click(onB.x, onB.y + 400);
  await settle(page);

  // Moving B takes the line's end with it: the move and the line, one step.
  const moveFrom = await worldToClient(page, { x: 330, y: 50 });
  const moveTo = await worldToClient(page, { x: 330 + 1000, y: 50 + 120 });
  assert.ok(moveTo.x < 1390 && moveTo.y < 890, `room to move (${JSON.stringify(moveTo)})`);
  const depth = (await state(page)).undoDepth;
  await drag(page, {
    from: moveFrom,
    samples: Array.from({ length: 10 }, (_, index) => ({
      x: moveFrom.x + ((moveTo.x - moveFrom.x) * (index + 1)) / 10,
      y: moveFrom.y + ((moveTo.y - moveFrom.y) * (index + 1)) / 10,
    })),
  });
  const moved = await node(page, b);
  assert.ok(Math.abs(moved.x - 1200) < 2, `B moved (${moved.x})`);
  const followed = await node(page, line.id);
  const end = worldJoints(followed).at(-1);
  const anchor = followed.stroke.to;
  assert.equal(anchor?.id, b, 'still joined');
  assert.ok(Math.abs(end.x - (moved.x + anchor.u * moved.width)) < 1, 'the end follows B');
  assert.ok(Math.abs(end.y - (moved.y + anchor.v * moved.height)) < 1);
  assert.ok(Math.abs(worldJoints(followed)[0].x - drawn[0].x) < 1, 'the start stays on A');
  assert.ok(
    followed.stroke.points.length > line.stroke.points.length,
    `stretched past its joints' length, it grows more (${line.stroke.points.length} → ${followed.stroke.points.length})`,
  );
  assert.equal((await state(page)).undoDepth, depth + 1, 'one undo step for both');

  // Undo puts both back.
  await page.keyboard.press('Control+z');
  await settle(page);
  assert.equal((await node(page, b)).x, 200);
  assert.deepEqual((await node(page, line.id)).stroke.points, line.stroke.points, 'the line too');

  // On the line, clear of its handles (its first is drawn at A's edge).
  const grip = { x: drawn[1].x - 80, y: drawn[1].y };
  // Its look, chosen after: the right-click menu.
  const between = await worldToClient(page, {
    x: grip.x,
    y: grip.y,
  });
  await page.mouse.click(between.x, between.y, { button: 'right' });
  await page.getByRole('menuitemradio', { name: 'Arrow', exact: true }).click();
  await page.waitForFunction(
    (id) => window.__refthing.nodes.find((n) => n.id === id)?.stroke?.end === 'arrow',
    line.id,
  );
  await page.getByRole('menuitemradio', { name: 'Dotted', exact: true }).click();
  await page.waitForFunction(
    (id) => window.__refthing.nodes.find((n) => n.id === id)?.stroke?.dash === 'dotted',
    line.id,
  );
  await page.keyboard.press('Escape');
  assert.deepEqual((await state(page)).selection, [line.id], 'the line is selected');

  // Dragged by itself it goes where it's put: off the nodes, it lets go of
  // them (one step, undone like any)...
  const dragLine = async (dy) => {
    const to = await worldToClient(page, {
      x: grip.x,
      y: grip.y + dy,
    });
    await drag(page, {
      from: between,
      samples: Array.from({ length: 8 }, (_, index) => ({
        x: between.x + ((to.x - between.x) * (index + 1)) / 8,
        y: between.y + ((to.y - between.y) * (index + 1)) / 8,
      })),
    });
  };
  const resting = await node(page, line.id);
  const steps = (await state(page)).undoDepth;
  await dragLine(300);
  const away = await node(page, line.id);
  assert.ok(Math.abs(away.y - resting.y - 300) < 2, `moved by itself (${away.y - resting.y})`);
  assert.equal(away.stroke.from, null, 'let go of A');
  assert.equal(away.stroke.to, null, 'let go of B');
  assert.deepEqual(away.stroke.points, resting.stroke.points, 'the same line');
  assert.equal((await node(page, a)).y, -80, 'A stays');
  assert.equal((await state(page)).undoDepth, steps + 1);
  await page.keyboard.press('Control+z');
  await settle(page);
  assert.equal((await node(page, line.id)).stroke.to?.id, b, 'undone: joined again');
  // ...and put down on nodes, it joins them where it lands.
  await dragLine(40);
  const landed = await node(page, line.id);
  assert.equal(landed.stroke.from?.id, a, 'on A');
  assert.equal(landed.stroke.to?.id, b, 'on B');
  assert.ok(landed.stroke.to.v > resting.stroke.to.v, 'where it was put down');

  // Selected, its joints show; its end dragged off B lets go of B.
  const handle = page.getByRole('button', { name: 'Line end' });
  await handle.waitFor();
  const box = await handle.boundingBox();
  const grab = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await drag(page, {
    from: grab,
    samples: Array.from({ length: 6 }, (_, index) => ({
      x: grab.x,
      y: grab.y + ((index + 1) * 260) / 6,
    })),
  });
  await page.waitForFunction(
    (id) => window.__refthing.nodes.find((n) => n.id === id)?.stroke?.to === null,
    line.id,
  );
  const loose = await node(page, line.id);
  assert.equal(loose.stroke.from?.id, a, 'the start is still joined');

  // The server has it all.
  await page.waitForTimeout(400);
  const saved = await (
    await context.request.get(`${BASE_URL}/api/boards/${seeded.boardId}`)
  ).json();
  const item = saved.items.find((candidate) => candidate.id === line.id);
  assert.equal(item.type, 'stroke');
  assert.equal(item.metadata.stroke.end, 'arrow');
  assert.equal(item.metadata.stroke.dash, 'dotted');
  assert.equal(item.metadata.stroke.to ?? null, null, 'let go: a merge patch null drops the key');

  // Its handles are measured against the board's own scale (the zoom that
  // shows all of it: about 1 here) and grow closer in than that, at half
  // the rate the line does.
  const start = page.getByRole('button', { name: 'Line start' });
  // Its size as laid out (a hovered handle is scaled up on top of that).
  const across = () =>
    start.evaluate((handle) => Number.parseFloat(getComputedStyle(handle).width));
  const zoomIn = async (notches) => {
    await page.mouse.move(700, 450);
    for (let notch = 0; notch < notches; notch += 1) await page.mouse.wheel(0, -100);
    // The wheel sets where the camera is going; wait until it is there.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          let last = Number.NaN;
          let still = 0;
          const started = performance.now();
          const frame = () => {
            const { zoom } = window.__refthing.viewport;
            still = zoom === last ? still + 1 : 0;
            last = zoom;
            if (still >= 5 || performance.now() - started > 3000) resolve();
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        }),
    );
    await settle(page);
  };
  // Further out than the whole board: the least (an end is 7/6 of 12 px).
  const least = await across();
  assert.ok(least >= 13 && least <= 15, `${least} px further out than the board`);
  // Four notches in (zoom about 1): the whole board's own zoom — still the least.
  await zoomIn(4);
  const atBoard = await across();
  assert.ok(atBoard >= 13 && atBoard <= 15.5, `${atBoard} px at the board's zoom`);
  // Four more (2.44x as close): the handle about 1.56x, not 2.44x.
  await zoomIn(4);
  const closer = (await across()) / atBoard;
  assert.ok(closer > 1.4 && closer < 1.75, `grown ${closer.toFixed(2)}x, not 2.44x`);
  // The same zoom on a board spread wider (something 2000 px away): it is
  // further in, against the whole of that board, so its handles are bigger.
  const narrow = await across();
  const far = await addPlugin(context.request, seeded.boardId, { name: 'Far', x: 2000, y: 0 });
  await page.waitForFunction((id) => window.__refthing.nodes.some((n) => n.id === id), far);
  await settle(page);
  const wider = (await across()) / narrow;
  assert.ok(wider > 1.25 && wider < 1.6, `bigger on a wider board (${wider.toFixed(2)}x)`);
});

test('between two plugins a stroke is a cable; Shift draws the line instead', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [{ name: 'anchor.png', x: -400, y: 300, width: 100, height: 100 }],
  });
  const echo = await addPlugin(context.request, seeded.boardId, { name: 'Echo', x: -200, y: 0 });
  const verb = await addPlugin(context.request, seeded.boardId, { name: 'Verb', x: 260, y: 0 });
  await openBoard(page, { ...seeded, ids: { ...seeded.ids, echo, verb } });

  await page.getByRole('button', { name: 'Draw', exact: true }).click();
  await page.getByRole('toolbar', { name: 'Draw' }).waitFor();

  // Echo → Verb, drawn: plugged in, and no line on the board.
  await draw(page, await nodeCenter(page, echo), await nodeCenter(page, verb));
  await page.waitForFunction(
    ([from, to]) => window.__refthing.nodes.find((n) => n.id === from)?.vst?.to === to,
    [echo, verb],
  );
  assert.equal((await strokes(page)).length, 0, 'a cable, not a line');

  // Undone, unplugged; with Shift, the line itself — and no cable.
  await page.keyboard.press('Control+z');
  await settle(page);
  assert.equal((await node(page, echo)).vst.to, null, 'undone');
  await draw(page, await nodeCenter(page, echo), await nodeCenter(page, verb), ['Shift']);
  const [line] = await strokes(page);
  assert.ok(line, 'a line');
  assert.equal(line.stroke.from?.id, echo);
  assert.equal(line.stroke.to?.id, verb);
  assert.equal((await node(page, echo)).vst.to, null, 'no cable');
});

test('a right click puts the pen away; turned off in settings, it opens the menu', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [{ name: 'a.png', x: -60, y: -60, width: 120, height: 120 }],
  });
  await openBoard(page, seeded);
  const toolbar = page.getByRole('toolbar', { name: 'Draw' });
  const menu = page.getByRole('menu').first();
  const spot = { x: 1100, y: 650 };
  const rightClick = () => page.mouse.click(spot.x, spot.y, { button: 'right' });

  await page.keyboard.press('p');
  await toolbar.waitFor();
  await rightClick();
  await toolbar.waitFor({ state: 'detached' });
  assert.equal(await menu.count(), 0, 'no menu with it');
  await rightClick();
  await menu.waitFor();
  await page.keyboard.press('Escape');

  const toggle = async (on) => {
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('switch', { name: 'Right-click stops drawing' }).setChecked(on);
    await page.getByRole('button', { name: 'Close settings' }).click();
  };
  await toggle(false);
  await page.keyboard.press('p');
  await toolbar.waitFor();
  await rightClick();
  await menu.waitFor();
  assert.equal(await toolbar.count(), 1, 'still drawing');
  await page.keyboard.press('Escape');
  await toggle(true);
});

test('an item under a line takes the pointer from it, the line selected or not', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [
      { name: 'a.png', x: -460, y: -80, width: 160, height: 160 },
      { name: 'mid.png', x: -80, y: -120, width: 160, height: 160 },
      { name: 'b.png', x: 300, y: -80, width: 160, height: 160 },
    ],
  });
  await openBoard(page, seeded);
  const mid = seeded.ids['mid.png'];
  await page.keyboard.press('p');
  await page.getByRole('toolbar', { name: 'Draw' }).waitFor();
  await draw(
    page,
    await nodeCenter(page, seeded.ids['a.png']),
    await nodeCenter(page, seeded.ids['b.png']),
  );
  await page.keyboard.press('Escape');
  const [line] = await strokes(page);
  assert.ok(line.zIndex > (await node(page, mid)).zIndex, 'the line is in front');
  const over = await worldToClient(page, { x: 30, y: 0 });
  const bare = await worldToClient(page, { x: -200, y: 0 });

  await page.mouse.click(over.x, over.y);
  assert.deepEqual((await state(page)).selection, [mid], 'the item, not the line over it');
  // In the open, the line is picked up — and its box covers no item.
  await page.mouse.click(bare.x, bare.y);
  assert.deepEqual((await state(page)).selection, [line.id]);
  await page.waitForTimeout(500); // not a double-click
  await page.mouse.click(over.x, over.y);
  assert.deepEqual((await state(page)).selection, [mid], 'the item, the line selected');
});
