/**
 * A GIF's timeline: the lone selected GIF gets the video bar's look — play
 * / pause, a scrub bar through its loop, which frame it's on — while the
 * animation stays on the canvas, each item on its own clock.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { animatedGif, launch, nodeCenter, openBoard, pixel, seedBoard } from './harness.mjs';

const RED = [220, 40, 40];
const GREEN = [40, 200, 60];
const BLUE = [40, 60, 220];
const YELLOW = [230, 210, 40];
const COLORS = [RED, GREEN, BLUE, YELLOW];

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
const which = (color) => COLORS.findIndex((candidate) => near(color, candidate));
const opacityOf = (locator) =>
  locator.evaluate((element) => Number(getComputedStyle(element).opacity));

test('a GIF plays, pauses, and scrubs frame by frame; each item on its own clock', async (t) => {
  const { page, context } = session;
  const gif = animatedGif(80, 60, COLORS, 25);
  const seeded = await seedBoard(context.request, {
    files: [
      { name: 'loop.gif', x: 150, y: 150, buffer: gif },
      { name: 'twin.gif', x: 400, y: 150, buffer: gif },
    ],
  });
  await openBoard(page, seeded);
  if (!(await page.evaluate(() => 'ImageDecoder' in window))) {
    t.skip('no ImageDecoder in this browser: GIFs show their first frame');
    return;
  }
  const id = seeded.ids['loop.gif'];
  const kind = await page.evaluate(
    (nodeId) => window.__refthing.nodes.find((node) => node.id === nodeId)?.kind,
    id,
  );
  assert.equal(kind, 'gif');
  const center = await nodeCenter(page, id);
  const twin = await nodeCenter(page, seeded.ids['twin.gif']);

  // It animates by itself.
  const seen = new Set();
  for (let sample = 0; sample < 12 && seen.size < 2; sample += 1) {
    seen.add(which(await pixel(page, center)));
    await page.waitForTimeout(120);
  }
  assert.ok(seen.size >= 2, `frames change: ${[...seen]}`);

  // Selected, its timeline comes up while the pointer is on it.
  await page.mouse.click(center.x, center.y);
  const bar = page.locator('.media-controls.gif .media-bar');
  await bar.waitFor({ state: 'attached' });
  await page.mouse.move(center.x, center.y + 5);
  await page.waitForTimeout(250);
  assert.equal(await opacityOf(bar), 1, 'the bar shows over the item');
  await page.mouse.move(center.x, center.y + 300);
  await page.waitForTimeout(300);
  assert.equal(await opacityOf(bar), 0, 'and goes when the pointer leaves');
  await page.mouse.move(center.x, center.y);
  await page.waitForTimeout(250);

  // Pause: the frame holds.
  await page.getByRole('button', { name: 'Pause' }).click();
  const counter = page.locator('.media-controls.gif .media-time');
  const held = await counter.textContent();
  const heldColor = which(await pixel(page, { x: center.x, y: center.y - 20 }));
  await page.waitForTimeout(700);
  assert.equal(await counter.textContent(), held, 'paused on its frame');
  assert.equal(which(await pixel(page, { x: center.x, y: center.y - 20 })), heldColor);
  // ... while the other copy of the same GIF keeps going.
  const twinSeen = new Set();
  for (let sample = 0; sample < 12 && twinSeen.size < 2; sample += 1) {
    twinSeen.add(which(await pixel(page, twin)));
    await page.waitForTimeout(120);
  }
  assert.ok(twinSeen.size >= 2, 'the twin plays on');

  // Scrub: a click on the bar picks the frame there, and the canvas shows it.
  const track = page.getByRole('slider', { name: 'Frame' });
  const box = await track.boundingBox();
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
  await page.waitForTimeout(150);
  assert.equal(await counter.textContent(), '3 / 4');
  assert.equal(which(await pixel(page, { x: center.x, y: center.y - 20 })), 2, 'blue: frame 3');
  assert.equal(
    await page.getByRole('button', { name: 'Play' }).count(),
    1,
    'still paused after scrubbing',
  );
  // Arrow keys step a frame.
  await track.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(100);
  assert.equal(await counter.textContent(), '4 / 4');

  // Space plays it again; double-click pauses it.
  await page.mouse.move(center.x, center.y);
  await page
    .locator('#canvas-host')
    .focus()
    .catch(() => undefined);
  await page.keyboard.press('Escape');
  await page.mouse.click(center.x, center.y);
  await page.keyboard.press('Space');
  await page.getByRole('button', { name: 'Pause' }).waitFor({ state: 'attached' });
  await page.mouse.dblclick(center.x, center.y);
  await page.getByRole('button', { name: 'Play' }).waitFor({ state: 'attached' });
});
