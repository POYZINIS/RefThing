import { type CSSProperties, useRef, useState } from 'react';
import type { ViewportState } from '@/canvas/BoardCanvas';
import { JOINT_HANDLE_PX, type Point } from '@/draw/strokes';

/**
 * A selected line's joints, as handles: drag one to bend the line there;
 * drag an end onto a node to join it to that node (or off one to let go).
 * Double-click a joint between the ends to take it out. The canvas shows the
 * line following the handle while it is dragged (`onPreview`); the change is
 * one step when it's let go (`onCommit`). The handles are `size` px across
 * (the ends a little more): they grow as the board is zoomed in, but less
 * than the line does (`jointHandlePx`).
 */
export function StrokeJoints({
  joints,
  shown,
  size = JOINT_HANDLE_PX.least,
  viewport,
  toWorld,
  onPreview,
  onCommit,
  onRemove,
}: {
  /** The joints in the world, where the line is drawn now. */
  joints: readonly Point[];
  /** Where each joint's handle shows, when not on the joint: an end
   *  stopped short of its node shows where the line is drawn to; null, a
   *  joint on the part not drawn, has none. */
  shown?: readonly (Point | null)[];
  /** A joint handle's size on screen, px. */
  size?: number;
  viewport: ViewportState;
  toWorld: (client: { x: number; y: number }) => Point;
  onPreview: (joints: Point[] | null) => void;
  /** The joints after a drag, which one moved, and the client point it was
   *  let go at (an end may join the node there). */
  onCommit: (joints: Point[], index: number, client: { x: number; y: number }) => void;
  onRemove: (index: number) => void;
}) {
  const [dragging, setDragging] = useState<number | null>(null);
  const moved = useRef<Point[] | null>(null);
  return (
    <div
      className="stroke-joints"
      data-dragging={dragging !== null}
      style={{ '--joint': `${size}px` } as CSSProperties}
    >
      {joints.map((joint, index) => {
        const end = index === 0 || index === joints.length - 1;
        // While one is dragged every handle stays put on the screen.
        const at = shown === undefined ? joint : shown[index];
        if (!at) return null;
        return (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: a joint is its place in the chain
            key={index}
            type="button"
            className={`stroke-joint ${end ? 'end' : ''}`}
            aria-label={end ? (index === 0 ? 'Line start' : 'Line end') : `Joint ${index}`}
            style={{
              left: viewport.x + at.x * viewport.zoom,
              top: viewport.y + at.y * viewport.zoom,
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              moved.current = null;
              setDragging(index);
            }}
            onPointerMove={(event) => {
              if (dragging !== index) return;
              const next = joints.map((point) => ({ ...point }));
              next[index] = toWorld({ x: event.clientX, y: event.clientY });
              moved.current = next;
              onPreview(next);
            }}
            onPointerUp={(event) => {
              if (dragging !== index) return;
              setDragging(null);
              const next = moved.current;
              moved.current = null;
              onPreview(null);
              if (next) onCommit(next, index, { x: event.clientX, y: event.clientY });
            }}
            onPointerCancel={() => {
              setDragging(null);
              moved.current = null;
              onPreview(null);
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (!end && joints.length > 2) onRemove(index);
            }}
          />
        );
      })}
    </div>
  );
}
