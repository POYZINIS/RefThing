import { useEffect, useRef, useState } from 'react';
import type { ViewportState } from '@/canvas/BoardCanvas';
import type { GifState } from '@/canvas/nodes/GifTextureSource';
import type { SpriteNode } from '@/canvas/nodes/types';
import { useProximityReveal } from '@/ui/useProximityReveal';
import {
  COMPACT,
  Control,
  PlayButton,
  Scrubber,
  SECTION_REVEAL_PX,
  sectionLayout,
} from './MediaPlayer';

/** The canvas's hold on a GIF item's animation (BoardCanvas). */
export type GifControls = {
  state: (id: string) => GifState | null;
  setPlaying: (id: string, playing: boolean) => void;
  seek: (id: string, ms: number) => void;
  seekFrame: (id: string, index: number) => void;
};

/**
 * A GIF's timeline, for the lone selected GIF: play / pause, a scrub bar
 * through its loop and which frame it's on — the video bar's look, coming
 * up as one section while the pointer is over the item. The animation
 * itself stays on the canvas (each GIF item keeps its own clock there); this
 * only reads and moves that clock. Nothing shows until the GIF's frames are
 * decoded, nor for a GIF of one frame.
 */
export function GifPlayer({
  node,
  viewport,
  gif,
}: {
  node: SpriteNode;
  viewport: ViewportState;
  gif: GifControls;
}) {
  const [state, setState] = useState<GifState | null>(() => gif.state(node.id));
  const [scrubbing, setScrubbing] = useState(false);
  // Playing when a scrub began: it pauses while scrubbed, then carries on.
  const resume = useRef(false);
  const zone = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const shown = useProximityReveal([zone, controls], scrubbing, SECTION_REVEAL_PX);

  // The canvas owns the clock: read it every frame (it moves on its own).
  useEffect(() => {
    let frame = 0;
    let last = '';
    const read = () => {
      const next = gif.state(node.id);
      const key = next ? `${next.playing}:${Math.round(next.timeMs)}:${next.frameIndex}` : '';
      if (key !== last) {
        last = key;
        setState(next);
      }
      frame = requestAnimationFrame(read);
    };
    frame = requestAnimationFrame(read);
    return () => cancelAnimationFrame(frame);
  }, [gif, node.id]);

  if (!state) return null;
  const layout = sectionLayout(node, viewport, COMPACT.video);
  const toggle = () => gif.setPlaying(node.id, !state.playing);
  const fraction = state.totalMs > 0 ? state.timeMs / state.totalMs : 0;
  const frameText = `${state.frameIndex + 1} / ${state.frameCount}`;

  return (
    <>
      <div ref={zone} className="media-zone" style={layout.frame} />
      <div
        ref={controls}
        className={`media-controls video gif ${layout.compact ? 'compact' : ''}`}
        data-revealed={shown}
        style={layout.controls}
      >
        <Control className="media-bar">
          <PlayButton playing={state.playing} flat onToggle={toggle} />
          <Scrubber
            fraction={fraction}
            rotation={node.rotation}
            label="Frame"
            step={1 / state.frameCount}
            valueText={`Frame ${frameText}`}
            // The loop's end is its last frame, not the first again.
            onSeek={(to) => gif.seek(node.id, Math.min(to, 0.9999) * state.totalMs)}
            onScrub={(active) => {
              setScrubbing(active);
              if (active) {
                resume.current = state.playing;
                if (state.playing) gif.setPlaying(node.id, false);
              } else if (resume.current) {
                gif.setPlaying(node.id, true);
                resume.current = false;
              }
            }}
          />
          <span className="media-time" title="Frame">
            {frameText}
          </span>
        </Control>
      </div>
    </>
  );
}
