import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fittedBox,
  MAX_RENDER_EDGE,
  MIN_RENDER_PX,
  pageLabel,
  pagePixelBudget,
  pdfProblem,
  pdfState,
  renderSize,
  shownPageWidth,
  turnPage,
} from '../src/pdf/pages.ts';

test('an item shows page 1 until it is turned', () => {
  assert.deepEqual(pdfState({}), { page: 1, aspect: null });
  assert.deepEqual(pdfState(null), { page: 1, aspect: null });
  assert.deepEqual(pdfState({ pdf: { page: 4, aspect: 0.75 } }), { page: 4, aspect: 0.75 });
  // Nonsense is page 1, unfitted.
  assert.deepEqual(pdfState({ pdf: { page: -3, aspect: 0 } }), { page: 1, aspect: null });
  assert.deepEqual(pdfState({ pdf: 'x' }), { page: 1, aspect: null });
  assert.equal(pdfState({ pdf: { page: 2.6 } }).page, 3);
});

test('turning stays within the document', () => {
  assert.equal(turnPage(1, -1, 10), 1);
  assert.equal(turnPage(10, 1, 10), 10);
  assert.equal(turnPage(3, 1, 10), 4);
  assert.equal(turnPage(3, 40, 10), 10);
  // Its length unknown: only kept above 0.
  assert.equal(turnPage(3, 40, null), 43);
  assert.equal(pageLabel(3, 12), '3 / 12');
  assert.equal(pageLabel(3, null), '3');
});

test('a page is rendered at least as large as it is shown, in steps', () => {
  const letter = 8.5 / 11;
  // The page shown 400 device px across renders at the √2 step above it.
  const size = renderSize(400, letter, 5e6);
  assert.ok(size.width >= 400 && size.width < 400 * Math.SQRT2 + 1, `${size.width}`);
  assert.equal(size.height, Math.floor(size.width / letter));
  // Nearby sizes share a render: zooming re-renders only now and then.
  assert.deepEqual(renderSize(410, letter, 5e6), size);
  // Exactly on a step is that step.
  assert.equal(renderSize(512, letter, 5e6).width, 512);
  assert.equal(renderSize(1, letter, 5e6).width, MIN_RENDER_PX);
});

test('a page render is bounded in pixels and on a side', () => {
  const letter = 8.5 / 11;
  const big = renderSize(20_000, letter, 5e6);
  assert.ok(big.width * big.height <= 5e6, `${big.width}x${big.height}`);
  assert.ok(big.width * big.height > 4.9e6, 'it uses the budget');
  // A long strip is held by its edge, not its area.
  const strip = renderSize(400, 0.05, 1e9);
  assert.ok(strip.height <= MAX_RENDER_EDGE, `${strip.height}`);
  assert.equal(pagePixelBudget(16), 8e6);
  assert.equal(pagePixelBudget(4), 3e6);
  assert.equal(pagePixelBudget(undefined), 5e6);
});

test('the page is fitted inside the box it is shown in', () => {
  assert.equal(shownPageWidth({ width: 200, height: 400 }, 1), 200);
  assert.equal(shownPageWidth({ width: 400, height: 200 }, 1), 200);
});

test("a file card takes its first page's shape once: centre and long edge kept", () => {
  const card = { x: 0, y: 0, width: 200, height: 240 };
  const letter = 8.5 / 11;
  const box = fittedBox(card, letter);
  assert.ok(box);
  assert.equal(box.height, 240);
  assert.ok(Math.abs(box.width - 240 * letter) < 1e-9);
  assert.ok(Math.abs(box.x + box.width / 2 - 100) < 1e-9, 'centre kept');
  assert.equal(box.y, 0);
  // A landscape page: the long edge across.
  const wide = fittedBox(card, 11 / 8.5);
  assert.ok(wide);
  assert.equal(wide.width, 240);
  // Already its shape: nothing to do.
  assert.equal(fittedBox({ x: 0, y: 0, width: 85, height: 110 }, letter), null);
  assert.equal(fittedBox(card, 0), null);
});

test("why a document can't be shown", () => {
  assert.equal(pdfProblem({ name: 'PasswordException' }), 'password-protected');
  assert.equal(pdfProblem({ name: 'InvalidPDFException' }), 'damaged');
  assert.equal(pdfProblem({ name: 'ResponseException' }), 'file missing');
  assert.equal(pdfProblem(new Error('?')), 'unreadable');
  assert.equal(pdfProblem(null), 'unreadable');
});
