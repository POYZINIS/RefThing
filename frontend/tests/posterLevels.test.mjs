import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepReadyLevels } from '../src/state/posterLevels.ts';

const blob = (hash, levels) => ({
  hash,
  mime_type: 'video/mp4',
  original_filename: `${hash}.mp4`,
  byte_size: 1,
  width: 320,
  height: 180,
  levels,
});
const board = (id, blobs) => ({
  board: { id },
  seq: 1,
  items: [],
  notes: [],
  groups: [],
  item_tags: {},
  tags: [],
  blobs,
});
const full = { width: 320, height: 180 };
const thumb = { width: 64, height: 36 };

test('a fetch read before a poster finished does not take the poster back', () => {
  // The socket announced the poster; then the older fetch landed.
  const current = board('b', [blob('clip', { full, thumb }), blob('other', { full })]);
  const fetched = board('b', [blob('clip', { full }), blob('other', { full })]);
  const merged = keepReadyLevels(fetched, current);
  assert.deepEqual(merged.blobs[0].levels, { full, thumb });
  // Blobs with nothing to keep are the fetched objects themselves.
  assert.equal(merged.blobs[1], fetched.blobs[1]);
  assert.deepEqual(fetched.blobs[0].levels, { full }, 'the fetched snapshot is not mutated');
});

test('what the fetch does say about a level wins: a redrawn poster carries its revision', () => {
  const current = board('b', [blob('tone', { thumb: { ...thumb, rev: 1 } })]);
  const fetched = board('b', [blob('tone', { thumb: { ...thumb, rev: 2 } })]);
  assert.equal(keepReadyLevels(fetched, current), fetched);
});

test('nothing is carried between boards, or onto a first load', () => {
  const fetched = board('b', [blob('clip', { full })]);
  assert.equal(keepReadyLevels(fetched, null), fetched);
  assert.equal(keepReadyLevels(fetched, board('a', [blob('clip', { full, thumb })])), fetched);
});

test('blobs the open snapshot never had come through as fetched', () => {
  const current = board('b', [blob('old', { full, thumb })]);
  const fetched = board('b', [blob('new', { full })]);
  assert.equal(keepReadyLevels(fetched, current), fetched);
});
