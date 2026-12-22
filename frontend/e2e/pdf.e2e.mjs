/**
 * PDFs show their pages on the board: rendered by PDF.js at the size they're
 * shown, the box fitted once to the first page's shape, turned in place —
 * the page bar under the lone selected PDF, PageDown / PageUp, the
 * right-click menu — one undo step a run of turns. A document that can't be
 * opened stays a card that says why.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { launch, nodeCenter, openBoard, pixel, seedBoard, settle, solidPdf } from './harness.mjs';

const RED = [210, 40, 40];
const GREEN = [40, 190, 70];
const BLUE = [40, 70, 210];

let session;
before(async () => {
  session = await launch();
});
after(async () => {
  await session.browser.close();
  assert.deepEqual(session.errors, [], 'page threw');
});

const near = (actual, expected) =>
  actual.every((channel, index) => Math.abs(channel - (expected[index] ?? 0)) < 40);
const node = (page, id) =>
  page.evaluate((nodeId) => window.__refthing.nodes.find((n) => n.id === nodeId), id);
const showing = (page, id, status) =>
  page.waitForFunction(([nodeId, want]) => window.__refthing.pdf(nodeId) === want, [id, status], {
    timeout: 15_000,
  });

test('a PDF shows its pages, fitted to them, turned in place', async () => {
  const { page, context } = session;
  const pdf = solidPdf([
    { width: 612, height: 792, color: RED },
    { width: 792, height: 612, color: GREEN },
    { width: 612, height: 792, color: BLUE },
  ]);
  const seeded = await seedBoard(context.request, {
    files: [{ name: 'brief.pdf', x: 200, y: 120, buffer: pdf }],
  });
  await openBoard(page, seeded);
  const id = seeded.ids['brief.pdf'];
  assert.equal((await node(page, id)).kind, 'pdf');

  // The first page, on the canvas; the card's box takes its shape once.
  await showing(page, id, 'page 1');
  await page.waitForFunction(
    (nodeId) => {
      const n = window.__refthing.nodes.find((candidate) => candidate.id === nodeId);
      return n && Math.abs(n.height / n.width - 792 / 612) < 0.01;
    },
    id,
    { timeout: 5000 },
  );
  await settle(page);
  const center = await nodeCenter(page, id);
  assert.ok(near(await pixel(page, center), RED), 'page 1 is red');
  const fitted = await node(page, id);
  assert.ok(Math.abs(fitted.pdf.aspect - 612 / 792) < 1e-6, 'the shape is recorded: fitted once');
  const undoDepth = await page.evaluate(() => window.__refthing.undoDepth);
  assert.equal(undoDepth, 0, 'fitting the box was no command of the user');

  // Selected, its page bar comes up while the pointer is on it.
  await page.mouse.click(center.x, center.y);
  const bar = page.locator('.media-controls.pdf .media-bar');
  await bar.waitFor({ state: 'attached' });
  await page.mouse.move(center.x, center.y + 5);
  await page.waitForTimeout(250);
  const label = page.locator('.media-controls.pdf .pdf-page');
  assert.equal(await label.textContent(), '1 / 3');
  assert.equal(await page.getByRole('button', { name: 'Previous page' }).isDisabled(), true);

  // The next page: a landscape page, letterboxed on paper in the portrait box.
  await page.getByRole('button', { name: 'Next page' }).click();
  await showing(page, id, 'page 2');
  await settle(page);
  assert.equal((await node(page, id)).pdf.page, 2);
  assert.ok(near(await pixel(page, center), GREEN), 'page 2 is green');
  const box = await page.evaluate((nodeId) => window.__refthing.painted(nodeId), id);
  const paper = await pixel(page, { x: center.x, y: box.y + 4 });
  assert.ok(near(paper, [255, 255, 255]), `paper above a wide page: ${paper}`);

  // PageDown: the last page. The bar's own buttons stop there. (A while
  // after the last turn: a separate undo step.)
  await page.waitForTimeout(900);
  await page.keyboard.press('PageDown');
  await showing(page, id, 'page 3');
  await settle(page);
  assert.ok(near(await pixel(page, center), BLUE), 'page 3 is blue');
  assert.equal(await label.textContent(), '3 / 3');
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(150);
  assert.equal((await node(page, id)).pdf.page, 3, 'no page past the last');

  // Turns a while apart undo one by one...
  await page.keyboard.press('Control+z');
  await showing(page, id, 'page 2');
  await page.keyboard.press('Control+z');
  await showing(page, id, 'page 1');
  await page.keyboard.press('Control+y');
  await page.keyboard.press('Control+y');
  await showing(page, id, 'page 3');
  // ... and a quick run of them is one step (its own: not folded into the
  // turn just redone).
  const depth = () => page.evaluate(() => window.__refthing.undoDepth);
  const before = await depth();
  await page.keyboard.press('PageUp');
  await page.keyboard.press('PageUp');
  await showing(page, id, 'page 1');
  assert.equal(await depth(), before + 1, 'one step for the run');
  await page.keyboard.press('Control+z');
  await showing(page, id, 'page 3');

  // The menu: Go to Page… opens the bar's page field.
  await page.mouse.click(center.x, center.y, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Go to Page…' }).click();
  const field = page.getByRole('spinbutton', { name: /^Page/ });
  await field.waitFor();
  await field.fill('2');
  await field.press('Enter');
  await showing(page, id, 'page 2');
  // ... and Previous Page from the menu.
  await page.mouse.click(center.x, center.y, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Previous Page' }).click();
  await showing(page, id, 'page 1');

  // The page is the item's: it is there after a reload.
  await page.reload();
  await page.waitForFunction((boardId) => window.__refthing?.boardId === boardId, seeded.boardId);
  await showing(page, id, 'page 1');
});

test("a PDF that can't be opened says why on its card", async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    files: [
      {
        name: 'broken.pdf',
        x: 200,
        y: 120,
        // A PDF's header, and nothing a reader could use.
        buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'latin1'),
      },
    ],
  });
  await openBoard(page, seeded);
  const id = seeded.ids['broken.pdf'];
  assert.equal((await node(page, id)).kind, 'pdf');
  await page.waitForFunction((nodeId) => window.__refthing.pdf(nodeId)?.startsWith('error:'), id, {
    timeout: 15_000,
  });
});
