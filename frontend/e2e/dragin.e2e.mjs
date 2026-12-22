/**
 * Pictures dragged in from a web browser: the drag carries the picture's
 * address (its `<img>` markup and a URI list), not its bytes, and RefThing
 * has the server download it. A local HTTP server stands in for the web
 * site (the e2e stack lets the server fetch from loopback; see stack.mjs).
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { launch, openBoard, seedBoard, settle, solidPng, state } from './harness.mjs';

let session;
let site;
let siteUrl;
before(async () => {
  session = await launch();
  const picture = solidPng(64, 32, [200, 60, 60]);
  site = createServer((request, response) => {
    if (request.url?.startsWith('/art/fox')) {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(picture);
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<html><body>a page</body></html>');
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
});
after(async () => {
  await session.browser.close();
  await new Promise((resolve) => site.close(resolve));
  assert.deepEqual(session.errors, [], 'page threw');
});

/** Drop a browser-style drag (no files) at a client point. */
function dropAddress(page, point, data) {
  return page.evaluate(
    ({ point, data }) => {
      const transfer = new DataTransfer();
      for (const [type, value] of Object.entries(data)) transfer.setData(type, value);
      const target = document.elementFromPoint(point.x, point.y);
      for (const type of ['dragenter', 'dragover', 'drop']) {
        target.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: point.x,
            clientY: point.y,
            dataTransfer: transfer,
          }),
        );
      }
    },
    { point, data },
  );
}

test('a picture dragged from a page lands where it was dropped', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    notes: [{ name: 'n', x: 0, y: 0, width: 160, height: 80, text: 'board' }],
  });
  await openBoard(page, seeded);
  const host = await page.locator('#canvas-host').boundingBox();
  const point = { x: host.x + host.width / 2, y: host.y + host.height / 2 };
  const before = (await state(page)).nodes.length;
  const undo = (await state(page)).undoDepth;

  // The picture inside a link, as Chrome hands it over: the markup has the
  // picture, the URI list has the link (a page — never fetched).
  await dropAddress(page, point, {
    'text/html': `<a href="${siteUrl}/post/1"><img src="${siteUrl}/art/fox?size=big" alt="fox"></a>`,
    'text/uri-list': `${siteUrl}/post/1`,
  });
  await page.waitForFunction((count) => window.__refthing.nodes.length > count, before);
  await settle(page);
  const after = await state(page);
  const added = after.nodes.find((node) => !seeded.ids.n || node.id !== seeded.ids.n);
  assert.ok(added, 'the picture is on the board');
  assert.equal(after.nodes.length, before + 1, 'only the picture, not the link');
  // Its true proportions (64×32), centred on the drop point.
  assert.ok(Math.abs(added.width / added.height - 2) < 0.02, `${added.width}×${added.height}`);
  const world = await page.evaluate(({ x, y }) => {
    const rect = document.getElementById('canvas-host').getBoundingClientRect();
    const view = window.__refthing.viewport;
    return { x: (x - rect.left - view.x) / view.zoom, y: (y - rect.top - view.y) / view.zoom };
  }, point);
  assert.ok(Math.abs(added.x + added.width / 2 - world.x) < 2, 'centred on x');
  assert.ok(Math.abs(added.y + added.height / 2 - world.y) < 2, 'centred on y');
  // Arriving and being placed is one undo step, like a dropped file.
  assert.ok(after.undoDepth <= undo + 1);
});

test('an address that is a page says why it did not come in', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    notes: [{ name: 'n', x: 0, y: 0, width: 160, height: 80, text: 'board' }],
  });
  await openBoard(page, seeded);
  const host = await page.locator('#canvas-host').boundingBox();
  await dropAddress(
    page,
    { x: host.x + 300, y: host.y + 300 },
    { 'text/uri-list': `${siteUrl}/gallery`, 'text/html': `<a href="${siteUrl}/gallery">x</a>` },
  );
  await page.getByText("Couldn't bring that in").waitFor();
  await page.getByText(/page, not a picture/).waitFor();
  assert.equal((await state(page)).nodes.length, 1, 'nothing added');
  // A picture only the page can read (a blob: address) says so too.
  await dropAddress(
    page,
    { x: host.x + 300, y: host.y + 300 },
    { 'text/uri-list': 'blob:https://site.test/1234' },
  );
  await page.getByText(/only this page can read it/).waitFor();
});
