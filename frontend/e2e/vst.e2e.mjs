/**
 * Plugins (VST) in the real app, as far as a browser can go without any
 * plugin installed: plugin items are cards with ports, a cable is pulled
 * from a port with real pointer input, the cable rules hold (an instrument
 * takes nothing in, no loops, one cable per output), and every cable is an
 * undo step. Whether a plugin then LOADS is the plugin host's business —
 * the server's own tests cover that against a scripted host; here the
 * plugins named don't exist, so each card says why it isn't playing.
 *
 * A plugin whose editor size is known is a header strip over its editor,
 * with the ports at the strip's ends. A plugin FILE dropped on the board is
 * never kept as a file: it stands for the installed plugin of that name.
 * (The editor itself — pictured in its node, live in the app's window — needs
 * real plugins and the desktop window; see vst-host/README.md.)
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  BASE_URL,
  drag,
  launch,
  nodeCenter,
  openBoard,
  seedBoard,
  settle,
  state,
  worldToClient,
} from './harness.mjs';

// vst/items.ts: a card's own px, where its ports sit in them, and the strip
// a plugin keeps over its editor once the editor's size is known.
const CARD = { width: 220, height: 84 };
const PORT_INSET = 15;
const HEADER = 40;

let session;
before(async () => {
  session = await launch();
});
after(async () => {
  await session.browser.close();
  assert.deepEqual(session.errors, [], 'page threw');
});

/** Put a plugin item on the board the way the app does (a `restore_item`). */
async function addPlugin(request, boardId, { name, instrument, x, y, view }) {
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
            // With an editor: as wide as it, the strip's height taller.
            ...(view ? { width: view.w, height: HEADER + view.h } : CARD),
            rotation: 0,
            z_index: 10,
            group_id: null,
            // No such plugin anywhere: the card stays a card.
            metadata: {
              vst: { uid: `VST3-e2e${name}`, name, vendor: 'E2E', instrument },
              ...(view ? { vst_view: view } : {}),
            },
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

/** A board with a synth and two effects, opened. */
async function pluginBoard(page, context) {
  const seeded = await seedBoard(context.request, {
    images: [{ name: 'anchor.png', x: -400, y: 0, width: 100, height: 100 }],
  });
  const ids = {
    synth: await addPlugin(context.request, seeded.boardId, {
      name: 'Synth',
      instrument: true,
      x: 0,
      y: 0,
    }),
    echo: await addPlugin(context.request, seeded.boardId, {
      name: 'Echo',
      instrument: false,
      x: 360,
      y: 0,
    }),
    verb: await addPlugin(context.request, seeded.boardId, {
      name: 'Verb',
      instrument: false,
      x: 360,
      y: 200,
    }),
  };
  await openBoard(page, { ...seeded, ids: { ...seeded.ids, ...ids } });
  return { ...seeded, ids };
}

const plugin = async (page, id) =>
  (await state(page)).nodes.find((candidate) => candidate.id === id);

/** A port's place on screen: at either end of the card — of its header
 *  strip, when the plugin's editor is under it. */
async function port(page, id, side) {
  const node = await plugin(page, id);
  const view = node.vst.view;
  const face = view
    ? { width: Math.max(view.w, CARD.width), header: HEADER }
    : { width: CARD.width, header: CARD.height };
  const unit = node.width / face.width;
  return worldToClient(page, {
    x: side === 'in' ? node.x + PORT_INSET * unit : node.x + node.width - PORT_INSET * unit,
    y: node.y + (face.header / 2) * unit,
  });
}

/** Pull a cable from a port to a point, as a sampled drag. */
async function pull(page, from, to) {
  const samples = Array.from({ length: 8 }, (_, index) => ({
    x: from.x + ((to.x - from.x) * (index + 1)) / 8,
    y: from.y + ((to.y - from.y) * (index + 1)) / 8,
  }));
  await drag(page, { from, samples });
  await settle(page);
}

const cableOf = async (page, id) => (await plugin(page, id)).vst.to;

test('plugins are cards with ports; cables are pulled between them and undone', async () => {
  const { page, context } = session;
  const { ids, boardId } = await pluginBoard(page, context);

  // Cards, painted where the model says, and not as plain file cards.
  for (const id of Object.values(ids)) {
    const node = await plugin(page, id);
    assert.equal(node.kind, 'vst');
    const painted = await page.evaluate((nodeId) => window.__refthing.painted(nodeId), id);
    assert.ok(painted && painted.width > 20, 'painted');
  }
  assert.equal((await plugin(page, ids.synth)).vst.instrument, true);

  // Synth out → Echo: dropped anywhere on the card.
  await pull(page, await port(page, ids.synth, 'out'), await nodeCenter(page, ids.echo));
  assert.equal(await cableOf(page, ids.synth), ids.echo, 'connected');
  assert.deepEqual((await state(page)).selection, [], 'a cable drag selects nothing');
  const depth = (await state(page)).undoDepth;
  assert.ok(depth >= 1, 'one undo step');

  // An instrument takes nothing in.
  await pull(page, await port(page, ids.echo, 'out'), await nodeCenter(page, ids.synth));
  assert.equal(await cableOf(page, ids.echo), null, 'refused');

  // From an input, reaching back: Verb's input pulled to Echo makes Echo → Verb.
  await pull(page, await port(page, ids.verb, 'in'), await nodeCenter(page, ids.echo));
  assert.equal(await cableOf(page, ids.echo), ids.verb, 'connected backwards');

  // No loops: Verb → Echo would feed Echo its own sound.
  await pull(page, await port(page, ids.verb, 'out'), await nodeCenter(page, ids.echo));
  assert.equal(await cableOf(page, ids.verb), null, 'a loop is refused');

  // Re-plugging: the Synth's cable moves from Echo to Verb (one per output).
  await pull(page, await port(page, ids.synth, 'out'), await nodeCenter(page, ids.verb));
  assert.equal(await cableOf(page, ids.synth), ids.verb, 're-plugged');

  // The server has it (the plugin host reads the board from there).
  await page.waitForTimeout(400);
  const saved = await (await context.request.get(`${BASE_URL}/api/boards/${boardId}`)).json();
  const metadata = (id) => saved.items.find((item) => item.id === id).metadata;
  assert.equal(metadata(ids.synth).vst_to, ids.verb);
  assert.equal(metadata(ids.echo).vst_to, ids.verb);
  assert.ok(!metadata(ids.verb).vst_to);

  // Undo takes the cable back to Echo; undo again unplugs Echo → Verb.
  await page.keyboard.press('Control+z');
  await settle(page);
  assert.equal(await cableOf(page, ids.synth), ids.echo, 'undone');
  await page.keyboard.press('Control+z');
  await settle(page);
  assert.equal(await cableOf(page, ids.echo), null, 'undone again');

  // Pulled off into nothing: unplugged.
  const out = await port(page, ids.synth, 'out');
  await pull(page, out, { x: out.x + 40, y: out.y + 260 });
  assert.equal(await cableOf(page, ids.synth), null, 'unplugged');

  // A press on a port that goes nowhere is a click on its card.
  const quiet = await port(page, ids.echo, 'out');
  await page.mouse.click(quiet.x, quiet.y);
  await settle(page);
  assert.deepEqual((await state(page)).selection, [ids.echo]);
  // …and the card still drags by its body.
  const before = await plugin(page, ids.echo);
  const middle = await nodeCenter(page, ids.echo);
  await pull(page, middle, { x: middle.x + 60, y: middle.y + 30 });
  const moved = await plugin(page, ids.echo);
  assert.ok(Math.abs(moved.x - before.x) > 20, 'moved by its body');
});

test('a plugin with an editor is a header over it, its ports on the header', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [{ name: 'anchor.png', x: -400, y: 0, width: 100, height: 100 }],
  });
  const view = { w: 480, h: 300 };
  const ids = {
    synth: await addPlugin(context.request, seeded.boardId, {
      name: 'Synth',
      instrument: true,
      x: 0,
      y: 0,
    }),
    // As the app leaves a plugin once its host has said how large its editor is.
    echo: await addPlugin(context.request, seeded.boardId, {
      name: 'Echo',
      instrument: false,
      x: 320,
      y: -100,
      view,
    }),
  };
  await openBoard(page, { ...seeded, ids: { ...seeded.ids, ...ids } });

  const echo = await plugin(page, ids.echo);
  assert.deepEqual(echo.vst.view, view);
  assert.deepEqual([echo.width, echo.height], [view.w, HEADER + view.h], 'left as it was');

  // The input is at the left end of the header strip: pulled back to the
  // Synth it makes Synth → Echo.
  await pull(page, await port(page, ids.echo, 'in'), await nodeCenter(page, ids.synth));
  assert.equal(await cableOf(page, ids.synth), ids.echo, 'connected from the header');
  await page.keyboard.press('Control+z');
  await settle(page);
  assert.equal(await cableOf(page, ids.synth), null);

  // Halfway down its left edge — where a card's port would be — is the
  // editor's own ground now: a drag there moves the node, and pulls no cable.
  const edge = await worldToClient(page, {
    x: echo.x + PORT_INSET,
    y: echo.y + echo.height / 2,
  });
  await pull(page, edge, { x: edge.x + 50, y: edge.y + 40 });
  assert.equal(await cableOf(page, ids.synth), null, 'no cable from the editor');
  const moved = await plugin(page, ids.echo);
  assert.ok(Math.abs(moved.x - echo.x) > 20, 'moved by its editor');
  assert.deepEqual([moved.width, moved.height], [echo.width, echo.height]);
});

test('a dropped plugin file is never kept as a file', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [{ name: 'anchor.png', x: -400, y: 0, width: 100, height: 100 }],
    // What an older RefThing made of a dropped plugin: a plain file card.
    files: [{ name: 'Old Drop.vst3', x: 0, y: 0, buffer: Buffer.alloc(64, 7) }],
  });
  await openBoard(page, seeded);
  const count = async () =>
    (await (await context.request.get(`${BASE_URL}/api/boards/${seeded.boardId}`)).json()).items
      .length;
  assert.equal(await count(), 2);

  // Dropped as from Explorer: the plugin is looked for among the installed
  // ones (there is no such plugin, or no plugin host at all) — and its file
  // is not uploaded.
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(64)], 'E2E Not Installed.VST3'));
    const target = document.elementFromPoint(700, 450);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
          clientX: 700,
          clientY: 450,
        }),
      );
    }
  });
  await page
    .locator('.toast', { hasText: /isn’t installed|Plugins aren’t available/ })
    .waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  assert.equal(await count(), 2, 'nothing was added');

  // The old file card offers its plugin, not the file.
  const card = await nodeCenter(page, seeded.ids['Old Drop.vst3']);
  await page.mouse.click(card.x, card.y, { button: 'right' });
  const menu = page.locator('.board-context-menu');
  await menu.getByRole('menuitem', { name: 'Load as Plugin' }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: 'Open', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
});

test('a plugin that is not there says so, and nothing breaks', async () => {
  const { page, context } = session;
  const { ids } = await pluginBoard(page, context);

  // The host was asked about the board; none of these plugins exists, with
  // or without a plugin host on this machine.
  await page.waitForFunction(
    (id) => {
      const vst = window.__refthing.vst;
      return vst.host !== null && !vst.syncing && vst.nodes[id] !== undefined;
    },
    ids.synth,
    { timeout: 30_000 },
  );
  const vst = await page.evaluate(() => window.__refthing.vst);
  assert.ok(['running', 'unavailable'].includes(vst.host), `host: ${vst.host}`);
  for (const id of Object.values(ids)) {
    assert.ok(['missing', 'unavailable'].includes(vst.nodes[id].status), vst.nodes[id].status);
  }

  // Double-click asks for the plugin's window: there is none to show.
  const centre = await nodeCenter(page, ids.verb);
  await page.mouse.dblclick(centre.x, centre.y);
  await page.locator('.toast', { hasText: 'Plugin not loaded' }).waitFor();

  // Its menu is a plugin's, not a file's.
  await page.mouse.click(centre.x, centre.y, { button: 'right' });
  const menu = page.locator('.board-context-menu');
  await menu.getByRole('menuitem', { name: 'Open Plugin Window' }).waitFor();
  await menu.getByRole('menuitem', { name: 'Reload Plugin' }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: 'Download' }).count(), 0);
  assert.equal(await menu.getByRole('menuitem', { name: 'Crop' }).count(), 0);
  assert.ok(await menu.getByRole('menuitem', { name: 'Unplug Cables' }).isDisabled());
  await page.keyboard.press('Escape');

  // Settings has the audio section either way.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('heading', { name: 'Audio' }).waitFor();
  if (vst.host !== 'running') return; // no plugin host on this machine

  // With a host: the output devices are listed, and the limit slider's
  // value is kept by the server once the slider has settled.
  const output = page.getByLabel('Output device');
  await output.locator('option').nth(1).waitFor({ state: 'attached' });
  assert.equal(await output.inputValue(), '', 'the system default');
  const limit = page.getByLabel('Plugins at once');
  assert.equal(await limit.inputValue(), '10');
  await limit.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expectLimit(context.request, 8);
  // Still running what it can of the board afterwards.
  await page.waitForFunction(() => !window.__refthing.vst.syncing);
  assert.equal((await page.evaluate(() => window.__refthing.vst)).host, 'running');
});

test('the board menu keeps plugins under More Formats, a format deep', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    images: [{ name: 'anchor.png', x: 0, y: 0, width: 100, height: 100 }],
  });
  await openBoard(page, seeded);

  // Open Folder really opens a folder on this computer: the request is
  // answered here instead, before any menu is up, and only counted.
  const opened = [];
  const openFolder = (url) => url.pathname === '/api/vst/folder';
  await page.route(openFolder, (route) => {
    opened.push(route.request().method());
    return route.fulfill({ status: 204 });
  });

  // The bare board's menu, opened well clear of the one image.
  const anchor = await nodeCenter(page, seeded.ids['anchor.png']);
  await page.mouse.click(anchor.x - 260, anchor.y - 160, { button: 'right' });
  const menus = page.locator('.board-context-menu');
  const root = menus.first();
  await root.getByRole('menuitem', { name: 'Add Files…' }).waitFor();
  // Plugins are not at the top of it.
  assert.equal(await root.getByRole('menuitem', { name: /Instrument|Effect|Plugin/ }).count(), 0);

  // Opening the menu asked what plugins there are; without a plugin host on
  // this machine there is no format to offer, and no empty submenu for it.
  await page.waitForFunction(() => window.__refthing.vst.available !== null, null, {
    timeout: 30_000,
  });
  const formats = root.getByRole('menuitem', { name: 'More Formats' });
  if (!(await page.evaluate(() => window.__refthing.vst.available))) {
    assert.equal(await formats.count(), 0);
    await page.keyboard.press('Escape');
    await page.unroute(openFolder);
    return;
  }

  // More Formats → VST3 → the plugins, instruments then effects, and the
  // folder they are installed in. Nothing there asks for a scan: the list
  // keeps itself up to date.
  await formats.hover();
  const vst3 = menus.nth(1).getByRole('menuitem', { name: 'VST3', exact: true });
  await vst3.waitFor();
  await vst3.hover();
  const plugins = menus.nth(2);
  await plugins.waitFor();
  assert.deepEqual(await plugins.locator('.menu-heading').allTextContents(), [
    'Instruments',
    'Effects',
  ]);
  await plugins.getByRole('menuitem', { name: 'Open Folder', exact: true }).waitFor();
  assert.equal(await plugins.getByRole('menuitem', { name: /scan/i }).count(), 0);

  // By keyboard (the pointer out of the way): → goes a level in, onto its
  // first row; ← backs out a level at a time, onto the row that opened it;
  // Escape closes the lot.
  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim());
  await page.mouse.move(anchor.x - 300, anchor.y - 200);
  await formats.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'VST3');
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() =>
    document.activeElement?.closest('.board-context-menu.submenu[aria-label="VST3"]'),
  );
  await page.keyboard.press('ArrowLeft');
  await menus.nth(2).waitFor({ state: 'detached' });
  assert.equal(await focused(), 'VST3');
  await page.keyboard.press('ArrowLeft');
  await menus.nth(1).waitFor({ state: 'detached' });
  assert.equal(await focused(), 'More Formats');
  await page.keyboard.press('ArrowRight');
  await menus.nth(1).getByRole('menuitem', { name: 'VST3', exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'VST3');
  await page.keyboard.press('ArrowRight');
  await menus.nth(2).waitFor();

  // Open Folder asks the server to show the folder — it names none itself —
  // and the menu is done.
  const asked = page.waitForRequest((request) => openFolder(new URL(request.url())));
  await menus.nth(2).getByRole('menuitem', { name: 'Open Folder', exact: true }).click();
  await asked;
  await root.waitFor({ state: 'detached' });
  assert.deepEqual(opened, ['POST']);
  await page.unroute(openFolder);
});

/** Wait for the server to hold a plugin limit. */
async function expectLimit(request, limit) {
  const deadline = Date.now() + 5000;
  let last;
  while (Date.now() < deadline) {
    last = (await (await request.get(`${BASE_URL}/api/vst/audio`)).json()).limit;
    if (last === limit) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(last, limit, 'the limit the server keeps');
}
