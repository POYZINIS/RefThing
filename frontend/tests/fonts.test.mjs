import assert from 'node:assert/strict';
import { test } from 'node:test';
import { customFont, fontFamily, noteStyle, restyled } from '../src/canvas/nodes/noteText.ts';
import { readFont, withFile } from '../src/fonts/sfnt.ts';
import { distinctWeights, nearestStep } from '../src/fonts/weights.ts';

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const file = (hash, from, to = from, italic = false) => ({ hash, weight: [from, to], italic });

/** The least of a font file: the tables the reader looks at. */
function fontFile({ names, weight = 400, italic = false, axes = [] }) {
  const table = (size, fill) => {
    const view = new DataView(new ArrayBuffer(size));
    fill(view);
    return new Uint8Array(view.buffer);
  };
  const text = names.map(([, value]) => value).join('');
  const strings = 6 + names.length * 12;
  const tables = {
    'OS/2': table(96, (view) => {
      view.setUint16(4, weight);
      view.setUint16(62, italic ? 1 : 0);
    }),
    name: table(strings + text.length * 2, (view) => {
      view.setUint16(2, names.length);
      view.setUint16(4, strings);
      let offset = 0;
      for (const [index, [id, value]] of names.entries()) {
        const at = 6 + index * 12;
        for (const [i, field] of [3, 1, 0x409, id, value.length * 2, offset].entries()) {
          view.setUint16(at + i * 2, field);
        }
        offset += value.length * 2;
      }
      for (const [i, char] of [...text].entries()) {
        view.setUint16(strings + i * 2, char.charCodeAt(0));
      }
    }),
    fvar: table(16 + axes.length * 20, (view) => {
      view.setUint16(4, 16);
      view.setUint16(8, axes.length);
      view.setUint16(10, 20);
      for (const [index, [tag, min, max]] of axes.entries()) {
        const at = 16 + index * 20;
        for (let i = 0; i < 4; i += 1) view.setUint8(at + i, tag.charCodeAt(i));
        view.setInt32(at + 4, min * 65536);
        view.setInt32(at + 12, max * 65536);
      }
    }),
  };
  if (axes.length === 0) delete tables.fvar;
  const entries = Object.entries(tables);
  const start = 12 + entries.length * 16;
  const out = new Uint8Array(start + entries.reduce((sum, [, bytes]) => sum + bytes.length, 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, entries.length);
  let at = start;
  for (const [index, [tag, bytes]] of entries.entries()) {
    const record = 12 + index * 16;
    for (let i = 0; i < 4; i += 1) out[record + i] = tag.charCodeAt(i);
    view.setUint32(record + 8, at);
    view.setUint32(record + 12, bytes.length);
    out.set(bytes, at);
    at += bytes.length;
  }
  return out.buffer;
}

test('a font file: its family, weights and style', () => {
  assert.deepEqual(readFont(fontFile({ names: [[1, 'Inter Light']], weight: 300, italic: true })), {
    family: 'Inter Light',
    weight: [300, 300],
    italic: true,
  });
  // The name all its weights share wins; a weight axis is a range.
  const variable = fontFile({
    names: [
      [1, 'Inter Light'],
      [16, 'Inter'],
    ],
    axes: [
      ['wdth', 75, 100],
      ['wght', 100, 900],
    ],
  });
  assert.deepEqual(readFont(variable), { family: 'Inter', weight: [100, 900], italic: false });
});

test('a font file: anything else is refused in words', () => {
  const words = /isn’t a \.ttf or \.otf font/;
  assert.throws(() => readFont(new TextEncoder().encode('hello there, world').buffer), words);
  assert.throws(() => readFont(new ArrayBuffer(0)), words);
  assert.throws(() => readFont(fontFile({ names: [[1, 'Cut']] }).slice(0, 60)), words);
});

test('weights: one step for each look, at its usual number', () => {
  // An installed Segoe UI: light, regular, semibold, bold, black.
  const look = (weight) => [300, 400, 600, 700].filter((limit) => weight > limit).length;
  assert.deepEqual(
    distinctWeights([100, 200, 300, 400, 500, 600, 700, 800, 900], look),
    [300, 400, 600, 700, 900],
  );
  assert.deepEqual(
    distinctWeights([100, 400, 900], () => 1),
    [400],
  );
  assert.equal(nearestStep([300, 400, 700], 640), 2);
  assert.equal(nearestStep([400], 900), 0);
});

test('added fonts: validated, joined by family, named apart from installed ones', () => {
  const font = { family: 'My "Font"\\', files: [file(HASH, 100, 900), { hash: '../x' }, null] };
  assert.deepEqual(customFont(font), { family: 'My Font', files: [file(HASH, 100, 900)] });
  assert.equal(customFont({ family: 'x', files: [] }), null);
  assert.equal(customFont('sans'), null);
  assert.ok(fontFamily(customFont(font)).startsWith('"RefThing My Font", '));

  const regular = { family: 'F', files: [file(HASH, 400)] };
  assert.equal(withFile(regular, file(OTHER, 700)).files.length, 2);
  assert.equal(withFile(regular, file(OTHER, 400, 400, true)).files.length, 2);
  assert.deepEqual(withFile(regular, file(OTHER, 400)).files, [file(OTHER, 400)]);
});

test('note style: old bold notes keep their weight; only changes are stored', () => {
  assert.equal(noteStyle({ style: { bold: true } }).weight, 700);
  assert.equal(noteStyle({ style: { bold: true, weight: 350 } }).weight, 350);
  assert.equal(noteStyle({ style: { weight: 5000, slant: -4, leading: 'x' } }).weight, 400);
  assert.equal(noteStyle({ style: { font: 'toString' } }).font, 'sans');

  const content = { text: 'a', scale: 2, style: { bold: true, italic: true } };
  assert.deepEqual(restyled(content, { slant: 12, italic: false }), {
    text: 'a',
    scale: 2,
    style: { weight: 700, slant: 12 },
  });
  assert.deepEqual(restyled(content, { weight: 400, italic: false }), { text: 'a', scale: 2 });
});
