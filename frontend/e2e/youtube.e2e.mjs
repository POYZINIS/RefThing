/**
 * YouTube videos: a link typed into a note, or dragged in, becomes a video
 * (its thumbnail, title and clip); double-click plays it in the
 * privacy-enhanced embed over it, whose bar sets the clip's in and out
 * points. Nothing here touches the network: the server's lookup and
 * YouTube's player are stood in for (the player speaks the IFrame API's
 * messages, as YouTube's does).
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  BASE_URL,
  launch,
  nodeCenter,
  openBoard,
  pixel,
  seedBoard,
  settle,
  solidPng,
  state,
} from './harness.mjs';

const VIDEO = 'abcdefghijk';
const RED = [210, 40, 40];

/** A stand-in for YouTube's embed: reports its time when listened to, and
 *  takes seekTo / playVideo / pauseVideo. */
const FAKE_PLAYER = `<!doctype html><html><body style="margin:0;background:#123">
<script>
const params = new URL(location.href).searchParams;
let time = Number(params.get('start') || 0);
let playing = params.get('autoplay') === '1';
let listening = false;
addEventListener('message', (event) => {
  let data; try { data = JSON.parse(event.data); } catch { return; }
  if (data.event === 'listening') listening = true;
  if (data.event === 'command') {
    if (data.func === 'seekTo') time = data.args[0];
    if (data.func === 'playVideo') playing = true;
    if (data.func === 'pauseVideo') playing = false;
  }
});
setInterval(() => {
  if (playing) time += 0.1;
  if (listening) parent.postMessage(JSON.stringify({ event: 'infoDelivery', info: { currentTime: time, playerState: playing ? 1 : 2 } }), '*');
}, 100);
</script></body></html>`;

let session;
let thumb;
const resolved = [];
before(async () => {
  session = await launch();
  const { page, context } = session;
  await context.request.post(`${BASE_URL}/api/auth/session`);
  // The thumbnail: a stored picture, as the server would keep one.
  const stored = await context.request.post(`${BASE_URL}/api/blobs`, {
    multipart: {
      file: { name: 'thumb.png', mimeType: 'image/png', buffer: solidPng(64, 36, RED) },
    },
  });
  const blob = await stored.json();
  thumb = {
    hash: blob.hash,
    original_filename: 'thumb.png',
    mime_type: 'image/png',
    byte_size: blob.byte_size,
    width: 64,
    height: 36,
    created_at: Date.now(),
    levels: {},
  };
  await page.route('**/api/youtube:resolve', async (route) => {
    const { id } = route.request().postDataJSON();
    resolved.push(id);
    await route.fulfill({ json: { id, title: 'A test clip', author: 'Someone', thumb } });
  });
  await page.route('https://www.youtube-nocookie.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: FAKE_PLAYER }),
  );
});
after(async () => {
  await session.browser.close();
  assert.deepEqual(session.errors, [], 'page threw');
});

const videos = async (page) => (await state(page)).nodes.filter((node) => node.kind === 'youtube');

test('a note that is only a link becomes the video; its clip is set while it plays', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    notes: [{ name: 'n', x: 200, y: 200, width: 320, height: 60, text: 'x' }],
  });
  await openBoard(page, seeded);
  const note = await nodeCenter(page, seeded.ids.n);
  await page.mouse.dblclick(note.x, note.y);
  await page.locator('.note-editor').waitFor();
  await page.keyboard.press('Control+a');
  await page.keyboard.type(`https://youtu.be/${VIDEO}?t=5`);
  await page.keyboard.press('Escape');

  await page.waitForFunction(() => window.__refthing.nodes.some((node) => node.kind === 'youtube'));
  await settle(page);
  const [video] = await videos(page);
  const after = await state(page);
  assert.equal(
    after.nodes.some((node) => node.id === seeded.ids.n),
    false,
    'the note became it',
  );
  assert.deepEqual(video.youtube, { id: VIDEO, start: 5, end: null, title: 'A test clip' });
  assert.equal(video.blobHash, thumb.hash, 'its picture is the thumbnail');
  assert.equal(Math.round(video.width), 320, 'as wide as the note was');
  assert.ok(Math.abs(video.width / video.height - 16 / 9) < 0.01);
  assert.deepEqual(after.selection, [video.id]);

  // Its face: the thumbnail (red) around the play badge.
  const center = await nodeCenter(page, video.id);
  await page.waitForFunction(() => true);
  await page.waitForTimeout(300);
  const edge = await pixel(page, { x: center.x - 120, y: center.y + 40 });
  assert.ok(edge[0] > 150 && edge[1] < 90, `thumbnail shows: ${edge}`);

  // Double-click plays it: the privacy-enhanced embed, from the in point.
  await page.mouse.dblclick(center.x, center.y);
  const frame = page.locator('iframe.live-media--youtube');
  await frame.waitFor();
  const src = new URL(await frame.getAttribute('src'));
  assert.equal(src.origin, 'https://www.youtube-nocookie.com');
  assert.equal(src.pathname, `/embed/${VIDEO}`);
  assert.equal(src.searchParams.get('start'), '5');

  // The bar: In and Out are set where the video is.
  const bar = page.locator('.media-controls.youtube');
  await page.waitForFunction(() => {
    const time = document.querySelector('.youtube-time')?.textContent ?? '';
    return /^0:0[5-9]/.test(time);
  });
  await bar.getByRole('button', { name: /^In/ }).click();
  await page.waitForTimeout(400);
  await bar.getByRole('button', { name: /^Out/ }).click();
  await settle(page);
  const [clipped] = await videos(page);
  assert.ok(
    clipped.youtube.start >= 5 && clipped.youtube.start < 7,
    `in: ${clipped.youtube.start}`,
  );
  assert.ok(clipped.youtube.end > clipped.youtube.start, `out: ${clipped.youtube.end}`);

  // The clip loops: once past the out point it is back at the in point.
  await page.waitForTimeout(900);
  const shown = await page.locator('.youtube-time').textContent();
  const [m, s] = shown.split(':');
  const at = Number(m) * 60 + Number(s);
  assert.ok(
    at >= clipped.youtube.start - 0.05 && at <= clipped.youtube.end + 0.3,
    `looping: ${shown}`,
  );

  // Clearing plays the whole video again.
  await bar.getByRole('button', { name: 'Clear In and Out' }).click();
  await settle(page);
  const [cleared] = await videos(page);
  assert.equal(cleared.youtube.start, null);
  assert.equal(cleared.youtube.end, null);

  // Undo puts the clip back.
  await page.mouse.click(center.x, center.y + 400);
  await page.keyboard.press('Control+z');
  await settle(page);
  const [undone] = await videos(page);
  assert.ok(undone.youtube.end !== null, 'undo restores the clip');
});

test('links among other words get a video each, once; a dragged link embeds', async () => {
  const { page, context } = session;
  const seeded = await seedBoard(context.request, {
    notes: [{ name: 'n', x: 200, y: 200, width: 300, height: 80, text: 'notes' }],
  });
  await openBoard(page, seeded);
  const note = await nodeCenter(page, seeded.ids.n);
  await page.mouse.dblclick(note.x, note.y);
  await page.locator('.note-editor').waitFor();
  await page.keyboard.press('Control+a');
  await page.keyboard.type(`watch https://www.youtube.com/watch?v=${VIDEO} later`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__refthing.nodes.some((node) => node.kind === 'youtube'));
  let all = await state(page);
  const noteNode = all.nodes.find((node) => node.id === seeded.ids.n);
  assert.ok(noteNode, 'the note stays');
  const [below] = all.nodes.filter((node) => node.kind === 'youtube');
  assert.ok(below.y > noteNode.y + noteNode.height, 'the video is under the note');

  // Editing the note again doesn't embed it twice.
  await page.mouse.dblclick(note.x, note.y);
  await page.locator('.note-editor').waitFor();
  await page.keyboard.press('End');
  await page.keyboard.type(' (great)');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  all = await state(page);
  assert.equal(all.nodes.filter((node) => node.kind === 'youtube').length, 1, 'still one video');

  // A link dragged from a browser (a thumbnail inside a link to the video).
  const host = await page.locator('#canvas-host').boundingBox();
  await page.evaluate(
    ({ x, y, video }) => {
      const transfer = new DataTransfer();
      transfer.setData(
        'text/html',
        `<a href="https://www.youtube.com/watch?v=${video}"><img src="https://i.ytimg.com/vi/${video}/hqdefault.jpg"></a>`,
      );
      transfer.setData('text/uri-list', `https://www.youtube.com/watch?v=${video}`);
      const target = document.elementFromPoint(x, y);
      for (const type of ['dragenter', 'dragover', 'drop']) {
        target.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            dataTransfer: transfer,
          }),
        );
      }
    },
    { x: host.x + host.width - 300, y: host.y + host.height - 200, video: 'zyxwvutsrqp' },
  );
  await page.waitForFunction(
    () => window.__refthing.nodes.filter((node) => node.kind === 'youtube').length === 2,
  );
  const dropped = (await videos(page)).find((node) => node.youtube.id === 'zyxwvutsrqp');
  assert.ok(dropped, 'the dragged video embeds (not its thumbnail as a picture)');
  assert.equal(
    (await state(page)).nodes.filter((node) => node.kind === 'image').length,
    0,
    'no picture came in',
  );
});
