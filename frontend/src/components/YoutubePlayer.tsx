import { type RefObject, useEffect, useRef, useState } from 'react';
import type { ViewportState } from '@/canvas/BoardCanvas';
import type { SpriteNode } from '@/canvas/nodes/types';
import { clipTime, EMBED_ORIGIN, embedUrl, setPoint, type YoutubeClip } from '@/media/youtube';
import { Icon } from '@/ui/Icon';
import { Control, PlayButton, sectionLayout } from './MediaPlayer';

/** What App drives on the live video: Space, the menu's in / out points. */
export type YoutubeHandle = {
  toggle: () => void;
  /** Where it is now, seconds (null until the embed has said). */
  time: () => number | null;
};

/** The embed's player states (YouTube's IFrame API). */
const PLAYING = 1;
const ENDED = 0;

/**
 * A YouTube item, playing: YouTube's privacy-enhanced embed
 * (youtube-nocookie.com) over the item, and under it the clip's own bar —
 * play / pause, the in and out points (set to where the video is, or
 * cleared), loop, and the time. The clip is the item's metadata
 * (`youtube.start` / `.end`): it plays from the in point and stops — or
 * loops — at the out point. The board talks to the embed with the IFrame
 * API's messages (no YouTube script in the page): it says where the video
 * is, and is told to seek, play and pause.
 */
export function YoutubePlayer({
  node,
  clip,
  viewport,
  handle,
  onClip,
  onMenu,
}: {
  node: SpriteNode;
  clip: YoutubeClip;
  viewport: ViewportState;
  handle: RefObject<YoutubeHandle | null>;
  onClip: (clip: { start: number | null; end: number | null }, label: string) => void;
  /** Right-click on the clip bar: the item's menu (the embed has its own). */
  onMenu: (client: { x: number; y: number }) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [time, setTime] = useState<number | null>(null);
  const [state, setState] = useState<number | null>(null);
  const [loop, setLoop] = useState(true);
  // The address is the clip as it was when playing began: a new in point
  // seeks, it doesn't reload the embed.
  const [src] = useState(() => embedUrl(clip, { origin: window.location.origin }));
  const timeRef = useRef<number | null>(null);
  timeRef.current = time;

  const post = (func: string, args: unknown[] = []) =>
    frame.current?.contentWindow?.postMessage(
      JSON.stringify({ event: 'command', func, args, id: node.id, channel: 'widget' }),
      EMBED_ORIGIN,
    );
  const postRef = useRef(post);
  postRef.current = post;

  // Ask the embed to report (it answers only once asked), until it does.
  useEffect(() => {
    let heard = false;
    const listen = () =>
      frame.current?.contentWindow?.postMessage(
        JSON.stringify({ event: 'listening', id: node.id, channel: 'widget' }),
        EMBED_ORIGIN,
      );
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== EMBED_ORIGIN || event.source !== frame.current?.contentWindow) return;
      let data: { event?: string; info?: unknown };
      try {
        data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      } catch {
        return;
      }
      heard = true;
      if (data.event === 'onStateChange' && typeof data.info === 'number') setState(data.info);
      if (data.event !== 'infoDelivery' && data.event !== 'initialDelivery') return;
      const info = data.info as { currentTime?: unknown; playerState?: unknown } | undefined;
      if (typeof info?.currentTime === 'number') setTime(info.currentTime);
      if (typeof info?.playerState === 'number') setState(info.playerState);
    };
    window.addEventListener('message', onMessage);
    const asking = window.setInterval(() => {
      if (heard) window.clearInterval(asking);
      else listen();
    }, 400);
    return () => {
      window.clearInterval(asking);
      window.removeEventListener('message', onMessage);
    };
  }, [node.id]);

  // The clip: from the in point (the address only knows whole seconds) to
  // the out point, then round again or stop.
  const started = useRef(false);
  useEffect(() => {
    if (time === null) return;
    const start = clip.start ?? 0;
    if (!started.current && state === PLAYING) {
      started.current = true;
      if (clip.start !== null && Math.abs(time - clip.start) > 0.3)
        postRef.current('seekTo', [start, true]);
      return;
    }
    const pastEnd = clip.end !== null && time >= clip.end - 0.05;
    if ((pastEnd && state === PLAYING) || (state === ENDED && clip.end !== null)) {
      postRef.current('seekTo', [start, true]);
      if (!loop) postRef.current('pauseVideo');
      else postRef.current('playVideo');
    }
  }, [time, state, clip.start, clip.end, loop]);

  const playing = state === PLAYING;
  useEffect(() => {
    const own: YoutubeHandle = {
      toggle: () => postRef.current(playing ? 'pauseVideo' : 'playVideo'),
      time: () => timeRef.current,
    };
    handle.current = own;
    return () => {
      if (handle.current === own) handle.current = null;
    };
  }, [handle, playing]);

  const layout = sectionLayout(node, viewport, {
    width: Number.POSITIVE_INFINITY,
    height: Number.POSITIVE_INFINITY,
  });
  const mark = (point: 'start' | 'end') => {
    if (time === null) return;
    onClip(setPoint(clip, point, time), point === 'start' ? 'Set In Point' : 'Set Out Point');
  };
  const known = time !== null;

  return (
    <>
      <iframe
        ref={frame}
        className="live-media live-media--youtube"
        data-item-id={node.id}
        title={clip.title ?? 'YouTube video'}
        src={src}
        style={{ ...layout.frame, opacity: node.opacity }}
        allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
        allowFullScreen
        // YouTube refuses to play an embed that sends no referrer.
        referrerPolicy="strict-origin-when-cross-origin"
        sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
      />
      <div
        className="media-controls video youtube compact"
        data-revealed="true"
        style={layout.controls}
      >
        <Control className="media-bar" onMenu={onMenu}>
          <PlayButton
            playing={playing}
            flat
            onToggle={() => post(playing ? 'pauseVideo' : 'playVideo')}
          />
          <button
            className="media-chip"
            type="button"
            disabled={!known}
            title="Start the clip here"
            onClick={() => mark('start')}
          >
            <span className="media-chip-label">In</span>
            {clip.start === null ? '—' : clipTime(clip.start, true)}
          </button>
          <button
            className="media-chip"
            type="button"
            disabled={!known}
            title="End the clip here"
            onClick={() => mark('end')}
          >
            <span className="media-chip-label">Out</span>
            {clip.end === null ? '—' : clipTime(clip.end, true)}
          </button>
          {(clip.start !== null || clip.end !== null) && (
            <button
              className="media-button flat"
              type="button"
              aria-label="Clear In and Out"
              title="Play the whole video"
              onClick={() => onClip({ start: null, end: null }, 'Clear In and Out')}
            >
              <Icon name="close" size={13} />
            </button>
          )}
          <span className="media-time youtube-time">{known ? clipTime(time, true) : '…'}</span>
          <button
            className="media-button flat"
            type="button"
            aria-pressed={loop}
            aria-label="Loop"
            title={loop ? 'Stop looping the clip' : 'Loop the clip'}
            onClick={() => setLoop((value) => !value)}
          >
            <Icon name="loop" size={15} />
          </button>
        </Control>
      </div>
    </>
  );
}
