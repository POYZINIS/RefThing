/**
 * YouTube videos on the board: the `youtube` item (blob = its thumbnail,
 * when one could be fetched; `metadata.youtube` = which video and which
 * part of it). Pure — links, clips and the embed's address — so it runs in
 * node tests.
 *
 * Playing is a `youtube-nocookie.com` embed: YouTube's privacy-enhanced
 * mode, which sets no tracking cookies until the video is played. It cuts
 * tracking; YouTube can still show ads in it.
 */

import type { Item } from '@/api/client';

export const YOUTUBE_TYPE = 'youtube';

/** Where embeds come from (privacy-enhanced mode). */
export const EMBED_ORIGIN = 'https://www.youtube-nocookie.com';

/** What a `youtube` item's metadata holds. Times in seconds; `null` = the
 *  video's own start / end. */
export type YoutubeClip = {
  id: string;
  start: number | null;
  end: number | null;
  title: string | null;
};

/** A link to a video: its id, where the link starts it, and whether it is
 *  a Short (portrait). */
export type YoutubeLink = { id: string; start: number | null; short: boolean };

const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be',
  'www.youtu.be',
]);

/** The video a link points at, or `null` for anything else. */
export function youtubeLink(address: string): YoutubeLink | null {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  let id: string | undefined;
  let short = false;
  if (host.endsWith('youtu.be')) {
    id = parts[0];
  } else if (parts[0] === 'watch') {
    id = url.searchParams.get('v') ?? undefined;
  } else if (parts[0] === 'shorts') {
    id = parts[1];
    short = true;
  } else if (parts[0] === 'embed' || parts[0] === 'live' || parts[0] === 'v') {
    id = parts[1];
  }
  if (!id || !ID.test(id)) return null;
  const start = parseTime(url.searchParams.get('t') ?? url.searchParams.get('start'));
  return { id, start, short };
}

/** Every video link in a piece of text, in order, once each. */
export function youtubeLinks(text: string): YoutubeLink[] {
  const found: YoutubeLink[] = [];
  const seen = new Set<string>();
  for (const [candidate] of text.matchAll(/https?:\/\/[^\s<>"'()]+/gi)) {
    const link = youtubeLink(candidate.replace(/[.,;:!?]+$/, ''));
    if (link && !seen.has(link.id)) {
      seen.add(link.id);
      found.push(link);
    }
  }
  return found;
}

/** Whether the text is nothing but one video link (a note that IS the
 *  video, rather than one that mentions it). */
export function onlyLink(text: string): YoutubeLink | null {
  const trimmed = text.trim();
  if (/\s/.test(trimmed)) return null;
  return youtubeLink(trimmed.replace(/^<|>$/g, ''));
}

/** `t=` / `start=`: `90`, `90s`, `1m30s`, `1h2m3s`. */
export function parseTime(value: string | null): number | null {
  if (!value) return null;
  const plain = /^\d+(\.\d+)?$/.exec(value);
  if (plain) return Number(value);
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(value);
  if (!parts || value === '') return null;
  const [, h = '0', m = '0', s = '0'] = parts;
  const total = Number(h) * 3600 + Number(m) * 60 + Number(s);
  return total > 0 ? total : null;
}

/** A `youtube` item's clip, read leniently from its metadata. */
export function youtubeClip(metadata: Record<string, unknown>): YoutubeClip | null {
  const raw = metadata.youtube as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ID.test(raw.id)) {
    return null;
  }
  const time = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const start = time(raw.start);
  let end = time(raw.end);
  if (start !== null && end !== null && end <= start) end = null;
  return {
    id: raw.id,
    start,
    end,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : null,
  };
}

/** The embed's address: privacy-enhanced, its JS API on (the board reads
 *  the time and loops the clip), starting at the clip's in point. */
export function embedUrl(
  clip: Pick<YoutubeClip, 'id' | 'start' | 'end'>,
  { origin, autoplay = true }: { origin: string; autoplay?: boolean },
): string {
  const params = new URLSearchParams({
    enablejsapi: '1',
    origin,
    rel: '0',
    playsinline: '1',
    autoplay: autoplay ? '1' : '0',
  });
  if (clip.start !== null) params.set('start', String(Math.floor(clip.start)));
  if (clip.end !== null) params.set('end', String(Math.ceil(clip.end)));
  return `${EMBED_ORIGIN}/embed/${clip.id}?${params}`;
}

/** The video's own page (to open it there). */
export function watchUrl(clip: Pick<YoutubeClip, 'id' | 'start'>): string {
  const start = clip.start ? `&t=${Math.floor(clip.start)}s` : '';
  return `https://www.youtube.com/watch?v=${clip.id}${start}`;
}

/** `1:05`, `1:02:03`, with tenths when asked (`1:05.3`). */
export function clipTime(seconds: number, tenths = false): string {
  const safe = Math.max(0, seconds);
  const whole = Math.floor(safe);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const fraction = tenths ? `.${Math.floor((safe - whole) * 10)}` : '';
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}${fraction}` : `${m}:${ss}${fraction}`;
}

/** "0:12 – 0:45", "from 0:12", "to 0:45", or `null` for the whole video. */
export function clipLabel(clip: Pick<YoutubeClip, 'start' | 'end'>): string | null {
  if (clip.start === null && clip.end === null) return null;
  if (clip.end === null) return `from ${clipTime(clip.start ?? 0)}`;
  if (clip.start === null) return `to ${clipTime(clip.end)}`;
  return `${clipTime(clip.start)} – ${clipTime(clip.end)}`;
}

/** The in or out point set at `time`, keeping the clip the right way
 *  round (an out point before the in point clears the in point, and the
 *  reverse). */
export function setPoint(
  clip: Pick<YoutubeClip, 'start' | 'end'>,
  point: 'start' | 'end',
  time: number,
): { start: number | null; end: number | null } {
  const at = Math.max(0, Math.round(time * 10) / 10);
  if (point === 'start') {
    return { start: at, end: clip.end !== null && clip.end <= at ? null : clip.end };
  }
  return { start: clip.start !== null && clip.start >= at ? null : clip.start, end: at };
}

/** World size for a new video item `width` across (16:9; a Short 9:16). */
export function videoBox(width: number, short: boolean): { width: number; height: number } {
  return short ? { width, height: (width * 16) / 9 } : { width, height: (width * 9) / 16 };
}

/** A new `youtube` item, ready for a `restore_item` op: blob = the
 *  thumbnail, when there is one. */
export function youtubeItem(fields: {
  id: string;
  boardId: string;
  clip: YoutubeClip;
  thumb: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  now?: number;
}): Item {
  const now = fields.now ?? Date.now();
  const { id: video, start, end, title } = fields.clip;
  return {
    id: fields.id,
    board_id: fields.boardId,
    type: YOUTUBE_TYPE,
    blob_hash: fields.thumb,
    x: fields.x,
    y: fields.y,
    width: fields.width,
    height: fields.height,
    rotation: 0,
    z_index: fields.zIndex,
    group_id: null,
    metadata: { youtube: { id: video, start, end, title } },
    created_at: now,
    updated_at: now,
  };
}
