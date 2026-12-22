import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addressKind,
  carriesAddress,
  dataUrlFile,
  droppedAddresses,
  droppedLinks,
  imageSources,
  largestCandidate,
  uriList,
} from '../src/state/dropped.ts';

const transfer = (data) => (type) => data[type] ?? '';

test('a picture inside a link: the picture, not the link', () => {
  const addresses = droppedAddresses(
    transfer({
      'text/html':
        '<a href="https://site.test/post/9"><img src="https://cdn.test/cat.jpg?w=1&amp;h=2" alt="cat"></a>',
      'text/uri-list': 'https://site.test/post/9',
    }),
  );
  assert.deepEqual(addresses, ['https://cdn.test/cat.jpg?w=1&h=2']);
});

test('srcset: the biggest candidate', () => {
  assert.equal(largestCandidate('a.jpg 320w, b.jpg 1280w, c.jpg 640w'), 'b.jpg');
  assert.equal(largestCandidate('a.jpg, b.jpg 2x'), 'b.jpg');
  assert.deepEqual(imageSources(`<IMG SRC='small.png' srcset="big.png 2x">`), ['big.png']);
  // Relative sources resolve against the drag's address.
  assert.deepEqual(
    droppedAddresses(
      transfer({
        'text/html': '<img src="/img/a.png">',
        'text/uri-list': 'https://site.test/gallery/',
      }),
    ),
    ['https://site.test/img/a.png'],
  );
});

test('a plain link, comments, and plain text', () => {
  assert.deepEqual(
    droppedAddresses(
      transfer({
        'text/html': '<a href="https://a.test/x.png">x</a>',
        'text/uri-list': 'https://a.test/x.png',
      }),
    ),
    ['https://a.test/x.png'],
  );
  assert.deepEqual(uriList('# comment\r\nhttps://a.test/x.png\r\n\r\nhttps://b.test/y.gif'), [
    'https://a.test/x.png',
    'https://b.test/y.gif',
  ]);
  assert.deepEqual(droppedAddresses(transfer({ 'text/plain': ' https://a.test/x.png ' })), [
    'https://a.test/x.png',
  ]);
  // Words are not an address.
  assert.deepEqual(droppedAddresses(transfer({ 'text/plain': 'hello there' })), []);
  // A getData that throws (a protected drag) reads as empty.
  assert.deepEqual(
    droppedAddresses(() => {
      throw new Error('protected');
    }),
    [],
  );
});

test('what each address is', () => {
  const own = 'http://127.0.0.1:7171';
  assert.equal(addressKind('https://cdn.test/cat.jpg', own), 'web');
  assert.equal(addressKind('data:image/png;base64,AAAA', own), 'data');
  assert.equal(addressKind('data:text/html,<b>x</b>', own), 'unreachable');
  assert.equal(addressKind('blob:https://site.test/1234', own), 'unreachable');
  assert.equal(addressKind('file:///C:/a.png', own), 'unreachable');
  assert.equal(addressKind('http://127.0.0.1:7171/blob/abc/full', own), 'own');
  assert.equal(addressKind('not an address', own), 'unreachable');
  assert.ok(carriesAddress(['text/uri-list']));
  assert.ok(carriesAddress(['text/plain', 'text/html']));
  assert.ok(!carriesAddress(['text/plain']));
});

test('a data: address becomes a file', async () => {
  const file = dataUrlFile('data:image/png;base64,iVBO Rw0K', 'drop');
  assert.ok(file);
  assert.equal(file.name, 'drop.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(
    [...new Uint8Array(await file.arrayBuffer())],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a],
  );
  const svg = dataUrlFile('data:image/svg+xml,%3Csvg%3E%3C/svg%3E');
  assert.equal(svg?.name, 'picture.svg');
  assert.equal(await svg?.text(), '<svg></svg>');
  assert.equal(dataUrlFile('data:image/png;base64,'), null);
  assert.equal(dataUrlFile('https://a.test/x.png'), null);
});

test('the links a drop carries, picture or not', () => {
  assert.deepEqual(
    droppedLinks(
      transfer({
        'text/html':
          '<a href="/watch?v=aaaaaaaaaaa"><img src="https://i.ytimg.test/vi/a/hq.jpg"></a>',
        'text/uri-list': 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      }),
    ),
    ['https://www.youtube.com/watch?v=aaaaaaaaaaa'],
  );
  assert.deepEqual(droppedLinks(transfer({ 'text/plain': 'https://youtu.be/aaaaaaaaaaa' })), [
    'https://youtu.be/aaaaaaaaaaa',
  ]);
});
