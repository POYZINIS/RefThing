/**
 * What a drag from a web browser carries. A picture dragged out of a page
 * brings its address, not its bytes: `text/html` holds the dragged markup
 * (`<img src>`, often inside a link), `text/uri-list` the address — the
 * LINK's when the picture is inside one — and `text/plain` the same as
 * text. So the picture's own `src` comes first, the list second, and a
 * plain-text address last.
 *
 * Pure: the caller hands in `getData` (DataTransfer's) so this runs in
 * node tests.
 */

/** The types a drop must carry to be one we take (besides `Files`). */
export const ADDRESS_TYPES = ['text/uri-list', 'text/html'] as const;

/** Whether a drag can carry an address we would take. */
export function carriesAddress(types: readonly string[]): boolean {
  return ADDRESS_TYPES.some((type) => types.includes(type));
}

/**
 * The addresses the drop brings, without repeats: each dragged picture's
 * own (the biggest `srcset` candidate, else `src`); with no picture, the
 * URI list's (a dragged link); with neither, a lone address typed as plain
 * text. Relative sources resolve against the list's first address when
 * there is one; any that still can't are dropped.
 */
export function droppedAddresses(getData: (type: string) => string): string[] {
  const html = safeGet(getData, 'text/html');
  const listed = uriList(safeGet(getData, 'text/uri-list'));
  const base = listed[0];
  const found: string[] = [];
  for (const source of imageSources(html)) {
    const resolved = resolve(source, base);
    if (resolved) found.push(resolved);
  }
  // A link with no picture in it: the list names where it goes. (With a
  // picture, the list names the link around it — a page, not wanted.)
  if (found.length === 0) found.push(...listed);
  if (found.length === 0) {
    const plain = safeGet(getData, 'text/plain').trim();
    if (/^(https?:|data:image\/)\S+$/i.test(plain)) found.push(plain);
  }
  return [...new Set(found)];
}

/**
 * The links a drop carries — the URI list, and each `<a href>` of the
 * dragged markup — whether or not a picture came with them: a video's
 * thumbnail dragged from its site is the link to the video, not a picture
 * to keep.
 */
export function droppedLinks(getData: (type: string) => string): string[] {
  const listed = uriList(safeGet(getData, 'text/uri-list'));
  const base = listed[0];
  const anchors: string[] = [];
  for (const [tag] of safeGet(getData, 'text/html').matchAll(/<a\b[^>]*>/gi)) {
    const href = attribute(tag, 'href');
    const resolved = href ? resolve(href, base) : null;
    if (resolved) anchors.push(resolved);
  }
  const plain = safeGet(getData, 'text/plain').trim();
  const typed = /^https?:\/\/\S+$/i.test(plain) ? [plain] : [];
  return [...new Set([...listed, ...anchors, ...typed])];
}

function safeGet(getData: (type: string) => string, type: string): string {
  try {
    return getData(type) ?? '';
  } catch {
    return '';
  }
}

/** `text/uri-list`: one address a line, `#` lines are comments. */
export function uriList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

const IMG_TAG = /<img\b[^>]*>/gi;

/** Each `<img>` in `html`: its best source (largest `srcset` candidate by
 *  width or density, else `src`), entity-decoded. */
export function imageSources(html: string): string[] {
  const sources: string[] = [];
  for (const [tag] of html.matchAll(IMG_TAG)) {
    const srcset = attribute(tag, 'srcset');
    const best = srcset ? largestCandidate(srcset) : null;
    const src = best ?? attribute(tag, 'src');
    if (src) sources.push(src);
  }
  return sources;
}

function attribute(tag: string, name: string): string | null {
  const pattern = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = pattern.exec(tag);
  if (!match) return null;
  const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
  return value ? decodeEntities(value) : null;
}

/** The candidate of a `srcset` with the largest `w` (or `x`) descriptor. */
export function largestCandidate(srcset: string): string | null {
  let best: { url: string; size: number } | null = null;
  // Candidates are comma-separated, but a data: URL holds commas too: split
  // only on commas followed by whitespace or ending a descriptor.
  for (const candidate of decodeEntities(srcset).split(/,\s+/)) {
    const [url, descriptor = '1x'] = candidate.trim().split(/\s+/);
    if (!url) continue;
    const size = Number.parseFloat(descriptor) || 1;
    if (!best || size > best.size) best = { url, size };
  }
  return best?.url ?? null;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    const lower = code.toLowerCase();
    if (lower in ENTITIES) return ENTITIES[lower] ?? whole;
    if (lower.startsWith('#x')) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
    return whole;
  });
}

function resolve(source: string, base: string | undefined): string | null {
  try {
    return new URL(source, base).href;
  } catch {
    return null;
  }
}

/** How a dropped address is brought in. */
export type AddressKind =
  /** Downloaded by the server (`items:fetch`). */
  | 'web'
  /** The bytes are in the address: made a file here and uploaded. */
  | 'data'
  /** This app's own page: nothing to bring in. */
  | 'own'
  /** A page-only address (`blob:`, `file:`, ...) nothing outside the page
   *  can read. */
  | 'unreachable';

export function addressKind(address: string, ownOrigin: string): AddressKind {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'unreachable';
  }
  if (url.protocol === 'data:')
    return /^data:(image|video|audio)\//i.test(address) ? 'data' : 'unreachable';
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'unreachable';
  if (url.origin === ownOrigin) return 'own';
  return 'web';
}

/** A `data:` address as a file (base64 or percent-encoded), or `null`. */
export function dataUrlFile(address: string, name = 'picture'): File | null {
  const match = /^data:([^;,]+)((?:;[^;,]*)*?)(;base64)?,(.*)$/is.exec(address);
  if (!match) return null;
  const mime = (match[1] ?? 'application/octet-stream').toLowerCase();
  const payload = match[4] ?? '';
  let bytes: Uint8Array;
  try {
    if (match[3]) {
      const binary = atob(payload.replace(/\s+/g, ''));
      bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(payload));
    }
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  const extension = mime.split('/')[1]?.replace('jpeg', 'jpg').replace(/\+.*$/, '') ?? 'bin';
  return new File([bytes as BlobPart], `${name}.${extension}`, { type: mime });
}
