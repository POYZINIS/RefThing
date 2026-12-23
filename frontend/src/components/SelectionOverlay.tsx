import { useEffect, useRef, useState } from 'react';
import type { ViewportState } from '@/canvas/BoardCanvas';
import { gestureRoles, heldModifiers, resolvePress } from '@/canvas/bindings';
import { screenToWorld } from '@/canvas/coordinates';
import { isHeld } from '@/canvas/heldKeys';
import { outlineRadius } from '@/canvas/nodes/registry';
import { type BoardNode, type NodeChange, nodeChangeKind } from '@/canvas/nodes/types';
import {
  applyToNode,
  type Box,
  type BoxTransform,
  beginAspectReset,
  beginFlip,
  beginMove,
  beginResize,
  beginRotate,
  CLICK_EPSILON_PX,
  finishAspectReset,
  type Gesture,
  type Guide,
  hitZone,
  isCorner,
  isEdge,
  type Modifiers,
  type Point,
  type Rect,
  recrop,
  SNAP_DISTANCE_PX,
  snapTranslate,
  stepGesture,
  type Zone,
  zoneCursor,
  zonesCollapsed,
} from '@/canvas/transform';
import {
  ACCENT,
  ACTIVE_EDGE_OUTLINE_PX,
  CORNER_HANDLE_PX,
  CORNER_HIT_ZONE_PX,
  EDGE_HIT_ZONE_PX,
  MIN_SCREEN_SIZE_PX,
  ROTATE_CURSOR,
  SELECTED_OUTLINE_PX,
} from './interactionConstants';

type SelectionOverlayProps = {
  /** Everything the shell frames and transforms: the selection plus any
   *  group-mates — a group is selected as one unit (§6 RULE 1). */
  nodes: BoardNode[];
  /** The RENDERED camera (what Pixi painted this frame), never the target. */
  viewport: ViewportState;
  /** Live per-node geometry while a gesture is in progress ([] clears). */
  onPreview: (changes: NodeChange[]) => void;
  /** One committed gesture → one undo entry. */
  onCommit: (changes: NodeChange[]) => void;
  /** Left press outside the box: the canvas controller hit-tests it. */
  onOutsidePress?: (event: PointerEvent) => void;
  /** A camera press on the shell (pan, drag-zoom) — handed to the canvas. */
  onChromePress?: (event: PointerEvent, action: 'pan' | 'drag_zoom' | 'move_window') => void;
  /** A click (no drag) on the body: re-select / Shift-toggle the node under
   *  the pointer, exactly like a click on bare canvas would. */
  onBodyClick?: (event: MouseEvent) => void;
  /** Other nodes' bounds a snap-move (Shift+Space) can align to. */
  snapTargets?: (exclude: ReadonlySet<string>) => Rect[];
  /** Alignment guides to draw while snapping ([] clears). */
  onGuides?: (guides: Guide[]) => void;
  editing?: boolean;
  /** §5B Crop mode (one image): the 8 zones move the frame over fixed
   *  content instead of scaling it; stretch only, no modifiers. */
  cropping?: boolean;
  /** §6 RULE 3: a locked group — outline only; move, resize, rotate and flip
   *  are all rejected. Clicks, double-click (drill in) and the menu remain. */
  locked?: boolean;
  /** Forwarded double-click (the shell covers selected nodes). */
  onDoubleClick?: (event: React.MouseEvent) => void;
  /** A lone selected 3D model: a body press bound to `orbit_view` (Alt)
   *  that DRAGS turns its camera; one that stays a click keeps its usual
   *  meaning (Alt+click: reset aspect). */
  onModelViewPress?: (event: PointerEvent) => void;
  /** A press on the body, before the bindings: true when it was taken (a
   *  palette swatch pulled out). */
  onSwatchPress?: (event: PointerEvent) => boolean;
};

/** §1 MULTI-SELECTED: exactly ONE box. A lone node's box is the node itself
 *  (rotation included); a multi-selection's box is the axis-aligned union. */
function selectionBox(nodes: BoardNode[]): Box | null {
  const only = nodes[0];
  if (!only) return null;
  if (nodes.length === 1) {
    return {
      x: only.x,
      y: only.y,
      width: only.width,
      height: only.height,
      rotation: only.rotation,
    };
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    const bounds = node.rotatedBounds();
    left = Math.min(left, bounds.left);
    top = Math.min(top, bounds.top);
    right = Math.max(right, bounds.right);
    bottom = Math.max(bottom, bounds.bottom);
  }
  return { x: left, y: top, width: right - left, height: bottom - top, rotation: 0 };
}

/** Live modifiers: Shift+Space is snap-move (plan), plain Shift is axis lock. */
/** Live gesture roles from the bindings table (constrain / center / snap). */
function modifiersOf(event: {
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): Modifiers {
  return gestureRoles(event, isHeld);
}

function unionOf(rects: Rect[]): Rect {
  return {
    left: Math.min(...rects.map((rect) => rect.left)),
    top: Math.min(...rects.map((rect) => rect.top)),
    right: Math.max(...rects.map((rect) => rect.right)),
    bottom: Math.max(...rects.map((rect) => rect.bottom)),
  };
}

function hostRect(): DOMRect {
  return document.getElementById('canvas-host')?.getBoundingClientRect() ?? new DOMRect();
}

/** The box projected into canvas-host-relative screen px. */
function screenBox(box: Box, viewport: ViewportState): Box {
  return {
    x: viewport.x + box.x * viewport.zoom,
    y: viewport.y + box.y * viewport.zoom,
    width: box.width * viewport.zoom,
    height: box.height * viewport.zoom,
    rotation: box.rotation,
  };
}

type ActiveGesture = {
  gesture: Gesture;
  pointerId: number;
  /** Geometry of every framed node at press — transforms apply to these
   *  originals, never to the live-previewed copies. */
  origin: BoardNode[];
  freeTransform: boolean;
  pressClient: Point;
  lastClient: Point;
  modifiers: Modifiers;
  /** Snap-move targets, gathered once per gesture on first use. */
  targets: Rect[] | null;
  /** Last previewed result — pointerup commits exactly what the user saw. */
  last: NodeChange[] | null;
  moved: boolean;
  pressEvent: PointerEvent;
  /** Hand the press to the model camera once it travels (Alt on a model). */
  viewOnDrag: boolean;
};

/**
 * The kind-agnostic transform shell (§0.7): one outline, 8 hover-revealed
 * zones, modifier-determined anchors. All geometry lives in
 * canvas/transform.ts; this component only routes pointer samples to it.
 */
export function SelectionOverlay({
  nodes,
  viewport,
  onPreview,
  onCommit,
  onOutsidePress,
  onChromePress,
  onBodyClick,
  snapTargets,
  onGuides,
  editing,
  locked = false,
  cropping = false,
  onDoubleClick,
  onModelViewPress,
  onSwatchPress,
}: SelectionOverlayProps) {
  const box = selectionBox(nodes);
  const [hovered, setHovered] = useState<Zone | null>(null);
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const [dragMode, setDragMode] = useState<Gesture['mode'] | null>(null);
  const active = useRef<ActiveGesture | null>(null);
  const lockedPress = useRef<Point | null>(null);
  const element = useRef<HTMLDivElement>(null);
  // Latest props for the window listeners (registered once).
  const latest = useRef({
    viewport,
    onPreview,
    onCommit,
    onBodyClick,
    snapTargets,
    onGuides,
    cropping,
    onModelViewPress,
  });
  latest.current = {
    viewport,
    onPreview,
    onCommit,
    onBodyClick,
    snapTargets,
    onGuides,
    cropping,
    onModelViewPress,
  };

  const collapsed =
    locked || (box ? zonesCollapsed(box, viewport.zoom, MIN_SCREEN_SIZE_PX) : false);
  const freeTransform = nodes.length > 0 && nodes.every((node) => node.capabilities.freeTransform);

  const zoneAt = (clientX: number, clientY: number): Zone | null => {
    if (!box) return null;
    const rect = hostRect();
    const zone = hitZone(
      { x: clientX - rect.left, y: clientY - rect.top },
      screenBox(box, viewport),
      EDGE_HIT_ZONE_PX,
      CORNER_HIT_ZONE_PX,
    );
    // §2 minimum size collapse: zones disabled → the whole box is body.
    return collapsed && zone !== null ? 'body' : zone;
  };

  const worldAt = (clientX: number, clientY: number, vp = viewport) =>
    screenToWorld({ clientX, clientY }, vp, hostRect());

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (editing || !box || active.current) return;
    const native = event.nativeEvent;
    const zone = zoneAt(event.clientX, event.clientY);
    if (zone === 'body' && onSwatchPress?.(native)) {
      event.preventDefault();
      return;
    }
    // The body of a lone selected model is also target `model`: a drag
    // there bound to `orbit_view` turns its camera (a click doesn't).
    const viewOnDrag =
      zone === 'body' &&
      !!onModelViewPress &&
      nodes.length === 1 &&
      nodes[0]?.kind === 'model' &&
      resolvePress(event.button, heldModifiers(event, isHeld), 'model') === 'orbit_view';
    // What this press means comes from the bindings table (canvas/bindings.ts),
    // never from hard-coded buttons or modifiers.
    const action =
      zone === null
        ? null
        : resolvePress(
            event.button,
            heldModifiers(event, isHeld),
            zone === 'body' ? 'selection' : 'handle',
          );
    if (action === 'pan' || action === 'drag_zoom' || action === 'move_window') {
      onChromePress?.(native, action);
      return;
    }
    if (zone === null) {
      if (event.button === 0) onOutsidePress?.(native);
      return;
    }
    if (action === null) return; // e.g. the right button: the menu follows
    // Locked: no gesture at all — the click itself is handled on release.
    if (locked) {
      lockedPress.current = { x: event.clientX, y: event.clientY };
      return;
    }
    const pointer = worldAt(event.clientX, event.clientY);
    let gesture: Gesture;
    if (action === 'rotate') {
      // §3 ROTATION: anywhere on the box, no handle.
      gesture = beginRotate(box, pointer);
    } else if (action === 'scale' && zone !== 'body') {
      gesture = beginResize(zone, box, pointer);
    } else if (action === 'flip' && nodes.every((node) => node.capabilities.flippable)) {
      // §3 FLIP: mirrors along the drag axis.
      gesture = beginFlip(box, pointer);
    } else if (action === 'reset_aspect' && nodes.length === 1 && !freeTransform) {
      // §3 RESET ASPECT RATIO — a click on the body only. Notes keep their
      // free aspect (sanctioned exception), so they have no square reset.
      gesture = beginAspectReset(box, pointer);
    } else {
      gesture = beginMove(pointer);
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = {
      gesture,
      pointerId: event.pointerId,
      origin: nodes.map((node) => ({ ...node })),
      freeTransform,
      pressClient: { x: event.clientX, y: event.clientY },
      lastClient: { x: event.clientX, y: event.clientY },
      modifiers: modifiersOf(event),
      targets: null,
      last: null,
      moved: false,
      pressEvent: native,
      viewOnDrag,
    };
    setDragMode(gesture.mode);
  };

  useEffect(() => {
    const distribute = (transform: BoxTransform, origin: BoardNode[]): NodeChange[] =>
      origin.map((node) => ({
        id: node.id,
        kind: nodeChangeKind(node),
        patch: applyToNode(transform, node),
      }));

    // One sample: re-run the gesture at the last pointer position with the
    // current modifiers (called on pointermove AND on modifier key changes,
    // so pressing Shift mid-drag takes effect without moving — §2 rule 4).
    const sample = () => {
      const current = active.current;
      if (!current) return;
      const { viewport: vp } = latest.current;
      const travel = Math.hypot(
        current.lastClient.x - current.pressClient.x,
        current.lastClient.y - current.pressClient.y,
      );
      if (travel >= CLICK_EPSILON_PX) current.moved = true;
      if (current.viewOnDrag && current.moved) {
        // Not a click after all: the model's camera takes the drag.
        active.current = null;
        setDragMode(null);
        latest.current.onPreview([]);
        latest.current.onModelViewPress?.(current.pressEvent);
        return;
      }
      // No drag threshold for moving (plan: "immediate, no threshold"), but
      // nothing previews until the pointer actually moves.
      if (travel === 0 && current.last === null) return;
      const pointer = screenToWorld(
        { clientX: current.lastClient.x, clientY: current.lastClient.y },
        vp,
        hostRect(),
      );
      const crop = latest.current.cropping && current.gesture.mode === 'resize';
      let transform = stepGesture(
        current.gesture,
        pointer,
        // Crop is always a free stretch from the opposite edge.
        crop ? { constrain: false, center: false } : current.modifiers,
        vp.zoom,
        crop || current.freeTransform,
      );
      if (!transform) return;
      const only = current.origin[0];
      if (crop && transform.kind === 'resize' && only) {
        const next = recrop(
          transform.from,
          only.crop,
          { x: only.flipX, y: only.flipY },
          transform.to,
        );
        const { rotation: _rotation, ...frame } = next.box;
        current.last = [
          { id: only.id, kind: nodeChangeKind(only), patch: { ...frame, crop: next.crop } },
        ];
        latest.current.onPreview(current.last);
        return;
      }
      const { snapTargets: targetsOf, onGuides: showGuides } = latest.current;
      if (transform.kind === 'translate' && current.modifiers.snap && targetsOf) {
        current.targets ??= targetsOf(new Set(current.origin.map((node) => node.id)));
        const moving = unionOf(current.origin.map((node) => node.rotatedBounds()));
        const snapped = snapTranslate(
          moving,
          transform.dx,
          transform.dy,
          current.targets,
          SNAP_DISTANCE_PX / vp.zoom,
        );
        transform = { kind: 'translate', dx: snapped.dx, dy: snapped.dy };
        showGuides?.(snapped.guides);
      } else {
        showGuides?.([]);
      }
      current.last = distribute(transform, current.origin);
      latest.current.onPreview(current.last);
    };

    const onMove = (event: PointerEvent) => {
      const current = active.current;
      if (!current || event.pointerId !== current.pointerId) return;
      current.lastClient = { x: event.clientX, y: event.clientY };
      current.modifiers = modifiersOf(event);
      sample();
    };

    const finish = (event: PointerEvent) => {
      const current = active.current;
      if (!current || event.pointerId !== current.pointerId) return;
      active.current = null;
      setDragMode(null);
      latest.current.onGuides?.([]);
      const { viewport: vp } = latest.current;
      if (current.gesture.mode === 'aspect-reset') {
        const pointer = screenToWorld(
          { clientX: event.clientX, clientY: event.clientY },
          vp,
          hostRect(),
        );
        const square = finishAspectReset(current.gesture, pointer, vp.zoom);
        if (square) {
          latest.current.onCommit(distribute(square, current.origin));
          return;
        }
      }
      if (!current.moved && current.gesture.mode !== 'resize' && current.gesture.mode !== 'flip') {
        // A click, not a drag: drop any sub-epsilon preview and let the
        // canvas treat it as a click on whatever node is under the pointer.
        latest.current.onPreview([]);
        if (current.gesture.mode === 'move') latest.current.onBodyClick?.(current.pressEvent);
        return;
      }
      if (current.last) latest.current.onCommit(current.last);
      else latest.current.onPreview([]);
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Control' || event.key === 'Meta') setCtrlHeld(event.type === 'keydown');
      const current = active.current;
      if (!current || (event.key !== 'Shift' && event.key !== 'Alt' && event.code !== 'Space')) {
        return;
      }
      // Let heldKeys see this key event first (it listens on the same target).
      queueMicrotask(() => {
        current.modifiers = modifiersOf(event);
        sample();
      });
    };
    const onBlur = () => setCtrlHeld(false);

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    // A cancelled pointer ends the gesture like a release, keeping what the
    // user last saw — the cursor must never stay locked.
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  if (!box) return null;
  const screen = screenBox(box, viewport);
  const activeZone = active.current?.gesture.mode === 'resize' ? active.current.gesture.zone : null;
  // While resizing, only the grabbed handle stays visible (§1 RESIZING).
  const shownZone = dragMode === 'resize' ? activeZone : dragMode ? null : hovered;

  const cursor = (() => {
    if (dragMode === 'rotate') return ROTATE_CURSOR;
    if (dragMode === 'move' || dragMode === 'aspect-reset' || dragMode === 'flip')
      return 'grabbing';
    if (dragMode === 'resize' && activeZone) return zoneCursor(activeZone, box.rotation);
    if (locked) return 'default';
    if (hovered === 'body' || hovered === null) return ctrlHeld ? ROTATE_CURSOR : 'grab';
    return ctrlHeld ? ROTATE_CURSOR : zoneCursor(hovered, box.rotation);
  })();

  // §4 RULE 3: while Editing the zones are not just hidden but gone — a
  // child with its own pointer-events would still take presses through the
  // shell's pointer-events: none.
  const zoneStrip = (style: React.CSSProperties, z: number) => (
    <div
      style={{
        position: 'absolute',
        pointerEvents: 'auto',
        zIndex: z,
        display: collapsed || editing ? 'none' : 'block',
        ...style,
      }}
    />
  );
  const edge = EDGE_HIT_ZONE_PX / 2;
  const corner = CORNER_HIT_ZONE_PX / 2;
  const handle = CORNER_HANDLE_PX / 2;
  // A lone colour tool is outlined along its own rounded shape: the hovered
  // edge thickens along the straight run only, a corner handle sits on the
  // curve.
  const only = nodes.length === 1 ? nodes[0] : undefined;
  const radius = only
    ? Math.min(outlineRadius(only) * viewport.zoom, screen.width / 2, screen.height / 2)
    : 0;
  const onCurve = radius * (1 - Math.SQRT1_2);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: canvas transform shell (pointer-only surface)
    <div
      ref={element}
      className={`selection-overlay${editing ? ' selection-overlay--editing' : ''}`}
      style={{
        left: screen.x,
        top: screen.y,
        width: screen.width,
        height: screen.height,
        cursor,
        // §4 RULE 3 — while editing, the shell is a pure visual: zones are
        // non-interactive, not merely hidden. A lone line's box is mostly
        // what lies around it: only its edges take presses, and the line
        // itself, on the canvas.
        pointerEvents: editing || only?.kind === 'stroke' ? 'none' : 'auto',
        outline:
          editing || cropping
            ? `${SELECTED_OUTLINE_PX}px dashed ${ACCENT}`
            : `${SELECTED_OUTLINE_PX}px solid ${ACCENT}`,
        borderRadius: radius,
        transform: `rotate(${box.rotation}deg)`,
        transformOrigin: 'center',
      }}
      onPointerDown={onPointerDown}
      onPointerMove={(event) => {
        if (!active.current) setHovered(zoneAt(event.clientX, event.clientY));
      }}
      onPointerLeave={() => {
        if (!active.current) setHovered(null);
      }}
      onPointerUp={(event) => {
        // Locked: no gesture ran, but a click (under the 3px epsilon) still
        // selects / Shift-toggles like anywhere else.
        const press = lockedPress.current;
        lockedPress.current = null;
        if (!locked || !press || event.button !== 0) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < CLICK_EPSILON_PX) {
          onBodyClick?.(event.nativeEvent);
        }
      }}
      onDoubleClick={editing ? undefined : onDoubleClick}
      onContextMenu={(event) => event.preventDefault()}
    >
      {/* Hit strips extend the shell past its outline so the outer half of
          every zone receives presses (§2: zones straddle the edge). */}
      {zoneStrip({ top: -edge, left: 0, width: '100%', height: EDGE_HIT_ZONE_PX }, 1)}
      {zoneStrip({ bottom: -edge, left: 0, width: '100%', height: EDGE_HIT_ZONE_PX }, 1)}
      {zoneStrip({ left: -edge, top: 0, height: '100%', width: EDGE_HIT_ZONE_PX }, 1)}
      {zoneStrip({ right: -edge, top: 0, height: '100%', width: EDGE_HIT_ZONE_PX }, 1)}
      {zoneStrip(
        { left: -corner, top: -corner, width: CORNER_HIT_ZONE_PX, height: CORNER_HIT_ZONE_PX },
        2,
      )}
      {zoneStrip(
        { right: -corner, top: -corner, width: CORNER_HIT_ZONE_PX, height: CORNER_HIT_ZONE_PX },
        2,
      )}
      {zoneStrip(
        { right: -corner, bottom: -corner, width: CORNER_HIT_ZONE_PX, height: CORNER_HIT_ZONE_PX },
        2,
      )}
      {zoneStrip(
        { left: -corner, bottom: -corner, width: CORNER_HIT_ZONE_PX, height: CORNER_HIT_ZONE_PX },
        2,
      )}
      {!editing && !collapsed && isEdge(shownZone) && (
        // §1: only the hovered edge segment thickens.
        <div
          style={{
            position: 'absolute',
            pointerEvents: 'none',
            background: ACCENT,
            ...(shownZone === 'top' || shownZone === 'bottom'
              ? { left: radius, right: radius, height: ACTIVE_EDGE_OUTLINE_PX }
              : { top: radius, bottom: radius, width: ACTIVE_EDGE_OUTLINE_PX }),
            ...(shownZone === 'top' && { top: -ACTIVE_EDGE_OUTLINE_PX / 2 }),
            ...(shownZone === 'bottom' && { bottom: -ACTIVE_EDGE_OUTLINE_PX / 2 }),
            ...(shownZone === 'left' && { left: -ACTIVE_EDGE_OUTLINE_PX / 2 }),
            ...(shownZone === 'right' && { right: -ACTIVE_EDGE_OUTLINE_PX / 2 }),
          }}
        />
      )}
      {!editing && !collapsed && isCorner(shownZone) && (
        // §1: a single 8x8 handle at the hovered corner only.
        <div
          style={{
            position: 'absolute',
            pointerEvents: 'none',
            width: CORNER_HANDLE_PX,
            height: CORNER_HANDLE_PX,
            background: ACCENT,
            border: '1.5px solid var(--color-sunken)',
            boxSizing: 'border-box',
            ...(shownZone.includes('top')
              ? { top: onCurve - handle }
              : { bottom: onCurve - handle }),
            ...(shownZone.includes('left')
              ? { left: onCurve - handle }
              : { right: onCurve - handle }),
          }}
        />
      )}
    </div>
  );
}
