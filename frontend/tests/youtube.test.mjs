import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clipLabel,
  embedUrl,
  onlyLink,
  parseTime,
  setPoint,
  watchUrl,
  youtubeClip,
  youtubeLink,
  youtubeLinks,
} from '../src/media/youtube.ts';

test('links to a video, in every shape YouTube writes them', () => {
  const id = 'dQw4w9WgXcQ';
  for (const link of [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?feature=share&v=${id}`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}&list=x`,
    `https://youtu.be/${id}`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}?start=3`,
    `https://www.youtube.com/live/${id}`,
    `http://youtu.be/${id}?si=abc`,
  ]) {
    assert.equal(youtubeLink(link)?.id, id, link);
  }
  assert.deepEqual(youtubeLink(`https://youtu.be/${id}?t=90`), { id, start: 90, short: false });
  assert.deepEqual(youtubeLink(`https://www.youtube.com/watch?v=${id}&t=1m30s`)?.start, 90);
  assert.deepEqual(youtubeLink(`https://www.youtube.com/shorts/${id}`), {
    id,
    start: null,
    short: true,
  });
  for (const other of [
    'https://www.youtube.com/',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/@channel',
    `https://evil.test/watch?v=${id}`,
    `https://youtube.com.evil.test/watch?v=${id}`,
    `javascript:alert('${id}')`,
    'not a link',
  ]) {
    assert.equal(youtubeLink(other), null, other);
  }
});

test('links in a note, and a note that is only a link', () => {
  const text =
    'look: https://youtu.be/aaaaaaaaaaa, and (https://www.youtube.com/watch?v=bbbbbbbbbbb). again https://youtu.be/aaaaaaaaaaa';
  assert.deepEqual(
    youtubeLinks(text).map((link) => link.id),
    ['aaaaaaaaaaa', 'bbbbbbbbbbb'],
  );
  assert.equal(onlyLink('  https://youtu.be/aaaaaaaaaaa \n')?.id, 'aaaaaaaaaaa');
  assert.equal(onlyLink('watch https://youtu.be/aaaaaaaaaaa'), null);
  assert.equal(onlyLink('https://example.com'), null);
});

test('times', () => {
  assert.equal(parseTime('90'), 90);
  assert.equal(parseTime('90s'), 90);
  assert.equal(parseTime('1h2m3s'), 3723);
  assert.equal(parseTime('2m'), 120);
  assert.equal(parseTime('soon'), null);
  assert.equal(parseTime(''), null);
  assert.equal(parseTime(null), null);
});

test('a clip from metadata, and its in and out points', () => {
  assert.deepEqual(
    youtubeClip({ youtube: { id: 'aaaaaaaaaaa', start: 12, end: 45, title: 'T' } }),
    {
      id: 'aaaaaaaaaaa',
      start: 12,
      end: 45,
      title: 'T',
    },
  );
  // An out point at or before the in point means none.
  assert.equal(youtubeClip({ youtube: { id: 'aaaaaaaaaaa', start: 12, end: 5 } })?.end, null);
  assert.equal(youtubeClip({ youtube: { id: '../x' } }), null);
  assert.equal(youtubeClip({}), null);

  assert.equal(clipLabel({ start: null, end: null }), null);
  assert.equal(clipLabel({ start: 12, end: 45 }), '0:12 – 0:45');
  assert.equal(clipLabel({ start: 72, end: null }), 'from 1:12');
  assert.equal(clipLabel({ start: null, end: 3723 }), 'to 1:02:03');

  assert.deepEqual(setPoint({ start: null, end: null }, 'start', 12.34), {
    start: 12.3,
    end: null,
  });
  assert.deepEqual(setPoint({ start: 12, end: null }, 'end', 30), { start: 12, end: 30 });
  // The wrong way round: the other point goes.
  assert.deepEqual(setPoint({ start: 12, end: 30 }, 'start', 40), { start: 40, end: null });
  assert.deepEqual(setPoint({ start: 12, end: 30 }, 'end', 5), { start: null, end: 5 });
});

test('the embed is privacy-enhanced and starts at the in point', () => {
  const url = new URL(
    embedUrl({ id: 'aaaaaaaaaaa', start: 12.7, end: 45.2 }, { origin: 'http://127.0.0.1:7171' }),
  );
  assert.equal(url.origin, 'https://www.youtube-nocookie.com');
  assert.equal(url.pathname, '/embed/aaaaaaaaaaa');
  assert.equal(url.searchParams.get('start'), '12');
  assert.equal(url.searchParams.get('end'), '46');
  assert.equal(url.searchParams.get('enablejsapi'), '1');
  assert.equal(url.searchParams.get('origin'), 'http://127.0.0.1:7171');
  assert.equal(
    watchUrl({ id: 'aaaaaaaaaaa', start: 12.7 }),
    'https://www.youtube.com/watch?v=aaaaaaaaaaa&t=12s',
  );
});
