/**
 * Browser gesture harness (RefThing_Testing_Conventions.txt).
 *
 * - Drives REAL input through Playwright's mouse (CDP → genuine
 *   PointerEvents with correct button/buttons, consistent pointerId,
 *   pointerType 'mouse'), one pointermove per sampled path point (§2).
 * - Every test builds its own board through the API — never touches boards
 *   it did not create.
 * - Assertions read `window.__refthing` (dev-only hook in App.tsx), which
 *   exposes the model next to where Pixi actually PAINTED each node.
 *
 * `npm run test:e2e` boots its own isolated stack (e2e/stack.mjs: temp data
 * dir, ports 7191/5191), so tests never see real boards.
 */
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';

// Set by e2e/stack.mjs (isolated stack) — or by you, to target a running one.
export const BASE_URL = process.env.BASE_URL ?? 'http://localhost:5191';

// ------------------------------------------------------------ fixtures --

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A solid-color RGB PNG — test fixtures need no image files on disk. */
export function solidPng(width, height, color) {
  return splitPng(width, height, color, color);
}

/** Left half one color, right half another: makes mirroring visible. */
export function splitPng(width, height, left, right) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) row.set(x < width / 2 ? left : right, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * An animated GIF of solid frames, one per colour of `colors` (at most 4
 * [r, g, b]), each shown `delayCs` hundredths of a second, looping. Written
 * as "uncompressed" LZW (a clear code every two pixels keeps codes 3 bits)
 * — fixtures need no encoder.
 */
export function animatedGif(width, height, colors, delayCs = 20) {
  const u16 = (value) => [value & 0xff, value >> 8];
  const palette = [...colors, [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]].slice(0, 4);
  const bytes = [
    ...Buffer.from('GIF89a', 'ascii'),
    ...u16(width),
    ...u16(height),
    0xf1, // global table of 4 colours
    0,
    0,
    ...palette.flat(),
    // Loop forever (NETSCAPE2.0).
    0x21,
    0xff,
    0x0b,
    ...Buffer.from('NETSCAPE2.0', 'ascii'),
    0x03,
    0x01,
    0,
    0,
    0,
  ];
  colors.slice(0, 4).forEach((_, index) => {
    bytes.push(0x21, 0xf9, 0x04, 0x04, ...u16(delayCs), 0, 0);
    bytes.push(0x2c, 0, 0, 0, 0, ...u16(width), ...u16(height), 0);
    // LZW, minimum code size 2: clear = 4, end = 5, codes 3 bits wide.
    const codes = [];
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      if (pixel % 2 === 0) codes.push(4);
      codes.push(index);
    }
    codes.push(5);
    const packed = [];
    let buffer = 0;
    let bits = 0;
    for (const code of codes) {
      buffer |= code << bits;
      bits += 3;
      while (bits >= 8) {
        packed.push(buffer & 0xff);
        buffer >>= 8;
        bits -= 8;
      }
    }
    if (bits > 0) packed.push(buffer & 0xff);
    bytes.push(2);
    for (let offset = 0; offset < packed.length; offset += 255) {
      const block = packed.slice(offset, offset + 255);
      bytes.push(block.length, ...block);
    }
    bytes.push(0);
  });
  bytes.push(0x3b);
  return Buffer.from(bytes);
}

/**
 * A PDF whose pages are solid colours: `pages` [{width, height, color}]
 * (points; color [r, g, b] 0–255), each page its own size. Written by hand
 * with a correct cross-reference table — fixtures need no PDF library.
 */
export function solidPdf(pages) {
  const objects = [];
  const pageIds = pages.map((_, index) => 3 + index * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  pages.forEach(({ width, height, color }, index) => {
    const id = pageIds[index];
    const [r, g, b] = color.map((channel) => (channel / 255).toFixed(3));
    const content = `${r} ${g} ${b} rg 0 0 ${width} ${height} re f`;
    objects[id] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${id + 1} 0 R /Resources << >> >>`;
    objects[id + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let body = '%PDF-1.4\n';
  const offsets = [];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = body.length;
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1)
    body += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/**
 * Create an isolated board: `images` [{name, x, y, width, height, color}],
 * `notes` [{x, y, width, height, text}], `files` [{name, x, y, buffer}].
 * Returns { boardId, name, ids }.
 */
export async function seedBoard(request, { images = [], notes = [], files = [] } = {}) {
  await request.post(`${BASE_URL}/api/auth/session`);
  const name = `e2e ${Date.now()} ${Math.random().toString(36).slice(2, 7)}`;
  const board = await (await request.post(`${BASE_URL}/api/boards`, { data: { name } })).json();
  const ids = {};
  for (const image of images) {
    const response = await request.post(`${BASE_URL}/api/boards/${board.id}/items:ingest`, {
      multipart: {
        meta: JSON.stringify({ [image.name]: { x: image.x, y: image.y } }),
        file: {
          name: image.name,
          mimeType: 'image/png',
          buffer: image.right
            ? splitPng(image.width, image.height, image.color, image.right)
            : solidPng(image.width, image.height, image.color ?? [90, 140, 220]),
        },
      },
    });
    const body = await response.json();
    ids[image.name] = body.items[0].item_id;
  }
  // Any other file type (Phase 11): [{ name, x, y, buffer }]; the server
  // sniffs the MIME and picks the item type.
  for (const file of files) {
    const response = await request.post(`${BASE_URL}/api/boards/${board.id}/items:ingest`, {
      multipart: {
        meta: JSON.stringify({ [file.name]: { x: file.x, y: file.y } }),
        file: { name: file.name, mimeType: 'application/octet-stream', buffer: file.buffer },
      },
    });
    const body = await response.json();
    ids[file.name] = body.items[0].item_id;
  }
  for (const note of notes) {
    const response = await request.post(`${BASE_URL}/api/boards/${board.id}/notes`, {
      data: {
        x: note.x,
        y: note.y,
        width: note.width,
        height: note.height,
        content_json: { text: note.text ?? 'note' },
        // Notes are text-only by default; a fixture that reads a note's
        // face from pixels gives it a fill.
        ...(note.fill ? { bg_color: note.fill } : {}),
      },
    });
    const body = await response.json();
    ids[note.name ?? note.text] = body.note.id;
  }
  return { boardId: board.id, name, ids };
}

// ------------------------------------------------------------- browser --

export async function launch() {
  const browser = await chromium.launch({
    headless: process.env.HEADED !== '1',
    // GPU=1: rasterize on the real GPU (like the WebView2 desktop shell)
    // instead of headless SwiftShader — needed for meaningful frame timing.
    args: process.env.GPU === '1' ? ['--use-angle=d3d11', '--ignore-gpu-blocklist'] : [],
  });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  return { browser, context, page, errors };
}

/** Open a seeded board in the UI (a `?board=` deep link) and wait until its
 *  nodes are painted. */
export async function openBoard(page, seeded) {
  await page.goto(`${BASE_URL}/?board=${seeded.boardId}`);
  await page.waitForFunction((id) => window.__refthing?.boardId === id, seeded.boardId);
  await page.waitForFunction(
    (count) => (window.__refthing?.nodes?.length ?? 0) >= count,
    Object.keys(seeded.ids).length,
  );
  await settle(page);
}

/** Switch boards the way a user does: the board switcher, then the row. */
export async function switchBoard(page, seeded) {
  await page.getByRole('button', { name: /^Boards/ }).click();
  await page.locator('.board-row', { hasText: seeded.name }).getByRole('button').first().click();
  await page.waitForFunction((id) => window.__refthing?.boardId === id, seeded.boardId);
}

/** Two animation frames: React commits, then Pixi paints. */
export function settle(page) {
  return page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

export function state(page) {
  return page.evaluate(() => {
    const hook = window.__refthing;
    return {
      selection: hook.selection,
      editing: hook.editing,
      drillGroupId: hook.drillGroupId,
      viewport: hook.viewport,
      nodes: hook.nodes,
      undoDepth: hook.undoDepth,
    };
  });
}

/** Screen-space (client px) center of a node from the model. */
export async function nodeCenter(page, id) {
  return page.evaluate((nodeId) => {
    const hook = window.__refthing;
    const node = hook.nodes.find((candidate) => candidate.id === nodeId);
    const host = document.getElementById('canvas-host').getBoundingClientRect();
    const { x, y, zoom } = hook.viewport;
    return {
      x: host.left + x + (node.x + node.width / 2) * zoom,
      y: host.top + y + (node.y + node.height / 2) * zoom,
    };
  }, id);
}

/**
 * Per-frame alignment probe: where Pixi painted each id and where the
 * selection shell's outline sits, as client-px AABBs — all read in ONE
 * evaluate so every value comes from the same frame. `painted` is keyed by id
 * when given an array.
 */
export function probe(page, ids) {
  return page.evaluate((nodeIds) => {
    const hook = window.__refthing;
    const rect = (element) => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    return {
      painted: Array.isArray(nodeIds)
        ? Object.fromEntries(nodeIds.map((id) => [id, hook.painted(id)]))
        : hook.painted(nodeIds),
      shell: rect(document.querySelector('.selection-overlay')),
      selection: hook.selection,
    };
  }, ids);
}

export function sameRect(a, b, tolerance = 1.5) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

/**
 * Dispatch a sampled path as real pointer input: down at the first sample's
 * origin, one move per sample, `onSample` after each (post-paint), then up.
 * `button`: 'left' | 'middle' | 'right'. `modifiers`: keys held throughout.
 */
export async function drag(page, { from, samples, button = 'left', modifiers = [], onSample }) {
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  for (const sample of samples) {
    await page.mouse.move(sample.x, sample.y);
    await settle(page);
    if (onSample) await onSample(sample);
  }
  await page.mouse.up({ button });
  for (const key of [...modifiers].reverse()) await page.keyboard.up(key);
  await settle(page);
}

/** The RGB of one screen pixel, as the user sees it. */
export async function pixel(page, point) {
  const png = await page.screenshot({
    clip: { x: Math.round(point.x), y: Math.round(point.y), width: 1, height: 1 },
  });
  return page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = new OffscreenCanvas(1, 1);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, png.toString('base64'));
}

/** World point → client px through the rendered camera. */
export function worldToClient(page, point) {
  return page.evaluate(({ x, y }) => {
    const host = document.getElementById('canvas-host').getBoundingClientRect();
    const view = window.__refthing.viewport;
    return { x: host.left + view.x + x * view.zoom, y: host.top + view.y + y * view.zoom };
  }, point);
}
