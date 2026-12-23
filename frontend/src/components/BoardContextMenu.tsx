import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '@/ui/Icon';
import { enter } from '@/ui/motion';

export type { Entry as MenuEntry };

type Choice = {
  label: string;
  active?: boolean;
  action: () => void;
  /** Render as a colour swatch (the label becomes its accessible name);
   *  null = "none", 'auto' = the automatic colour. */
  swatch?: string | null;
  /** An independent on/off (Bold, Italic) rather than one-of-several. */
  toggle?: boolean;
  /** Render as an icon (the label becomes its accessible name). */
  icon?: IconName;
  /** Set apart from the choices before it: another kind of choice. */
  apart?: boolean;
};
/** A value dragged along a range. */
type Slider = {
  value: number;
  min: number;
  max: number;
  step: number;
  /** The value as shown beside it. */
  text: string;
  /** Nothing to choose (the text says why). */
  disabled?: boolean;
  /** While it is dragged: show it. */
  onSlide: (value: number) => void;
  /** Let go, or stepped with a key: keep it. */
  onSettle: (value: number) => void;
};
type Entry =
  /** A line between groups of entries — or, as a `heading`, the name of the
   *  group that follows. */
  | { separator: true; label: string; heading?: boolean }
  | {
      separator?: false;
      label: string;
      /** A checkable entry (e.g. Grayscale): renders a check when on. */
      checked?: boolean;
      shortcut?: string;
      disabled?: boolean;
      action: () => void;
      /** Renders the entry as a labelled row of inline choices (e.g. opacity
       *  presets) instead of a single command. */
      choices?: Choice[];
      /** Renders the entry as a labelled slider. */
      slider?: Slider;
      /** The CSS font its label (or its `detail`) is written in. */
      font?: string;
      /** What a submenu's row is set to now. */
      detail?: string;
      /** A small button at the end of the row that takes the entry away. */
      remove?: { label: string; action: () => void };
      /** Picking a choice leaves the menu open (styling several things). */
      keepOpen?: boolean;
      /** Renders an inline text field; Enter submits (e.g. "New tag…"). */
      input?: { placeholder: string; onSubmit: (value: string) => void };
      /** A nested menu, opened beside this row by hover, click or →. It may
       *  hold nested menus of its own. */
      submenu?: Entry[];
    };

const isRange = (target: EventTarget | null): target is HTMLInputElement =>
  target instanceof HTMLInputElement && target.type === 'range';

/** Every enabled button and slider of the menu (or submenu) holding
 *  `element`. */
function siblingsOf(element: Element | null): HTMLElement[] {
  const menu = element?.closest('[role="menu"]');
  if (!menu) return [];
  return [
    ...menu.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input[type="range"]:not(:disabled)',
    ),
  ].filter((control) => control.closest('[role="menu"]') === menu);
}

export function BoardContextMenu({
  position,
  entries,
  onClose,
}: {
  position: { x: number; y: number };
  entries: Entry[];
  onClose: () => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (!layer.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        onClose();
        return;
      }
      // A text field keeps its own keys (the tag name being typed). A slider
      // keeps ← and →; ↑ and ↓ move on, as from any row.
      if (event.target instanceof HTMLInputElement && !isRange(event.target)) return;
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      event.stopPropagation();
      const focused = document.activeElement;
      const rows = siblingsOf(focused);
      const index = rows.indexOf(focused as HTMLElement);
      rows[(index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus();
    };
    window.addEventListener('pointerdown', closeOutside);
    const element = layer.current;
    element?.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', closeOutside);
      element?.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  // The menu and its open submenus share one layer (outside clicks close
  // them all).
  return (
    <div ref={layer} className="board-context-menu-layer">
      <MenuLevel label="Board actions" entries={entries} point={position} onClose={onClose} />
    </div>
  );
}

/** What a choice's button shows (a swatch is its own background). */
function ChoiceFace({ choice }: { choice: Choice }) {
  if (choice.icon) return <Icon name={choice.icon} size={15} />;
  return choice.swatch === undefined ? choice.label : null;
}

/** A labelled slider. Dragging shows each value; letting go keeps the last
 *  (the platform's `change`, which React folds into `onChange`). */
function SliderRow({ label, slider }: { label: string; slider: Slider }) {
  const input = useRef<HTMLInputElement>(null);
  const settle = useRef(slider.onSettle);
  settle.current = slider.onSettle;
  // A layout effect: it lets go before the slider leaves the page, when the
  // browser reports a drag cut short (Escape closes the menu) as a change.
  useLayoutEffect(() => {
    const element = input.current;
    const onChange = () => settle.current(Number(element?.value));
    element?.addEventListener('change', onChange);
    return () => element?.removeEventListener('change', onChange);
  }, []);
  return (
    <label className={slider.disabled ? 'menu-slider disabled' : 'menu-slider'}>
      <span>{label}</span>
      <input
        ref={input}
        type="range"
        aria-label={label}
        aria-valuetext={slider.text}
        min={slider.min}
        max={slider.max}
        step={slider.step}
        disabled={slider.disabled}
        value={slider.value}
        onChange={(event) => slider.onSlide(Number(event.target.value))}
      />
      <output>{slider.text}</output>
    </label>
  );
}

/**
 * One menu: the board's own (at `point`), or a submenu beside the `row` it
 * was opened from. It keeps its own open submenu, which is another of these.
 */
function MenuLevel({
  label,
  entries,
  point,
  row,
  focus = false,
  onClose,
  onBack,
}: {
  label: string;
  entries: Entry[];
  point?: { x: number; y: number };
  row?: DOMRect;
  /** Opened from the keyboard: its first entry takes the focus. */
  focus?: boolean;
  onClose: () => void;
  /** ← in a submenu: back onto the row it was opened from. */
  onBack?: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [location, setLocation] = useState<{ x: number; y: number } | null>(point ?? null);
  /** The open submenu: its row's label and where the row is on screen. */
  const [open, setOpen] = useState<{ label: string; row: DOMRect; focus: boolean } | null>(null);
  const nested = row !== undefined;
  useLayoutEffect(() => {
    if (nested) return;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    enter(menu.current, 'pop');
  }, [nested]);
  // Keep the whole menu on screen, re-measured whenever it changes size
  // (fonts arriving, rows re-rendering as a note is styled, a list filling
  // in). A submenu sits beside its row — to the right, or to the left when
  // the right would leave the window — and never below the bottom edge.
  const pointX = point?.x;
  const pointY = point?.y;
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const place = () => {
      // Layout size, not the bounding box: the pop-in animation scales it.
      const { offsetWidth: width, offsetHeight: height } = element;
      let x = pointX ?? 0;
      let y = pointY ?? 0;
      if (row) {
        const right = row.right + 2;
        x = right + width + 8 <= window.innerWidth ? right : row.left - width - 2;
        y = row.top - 5;
      }
      const next = {
        x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
        y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
      };
      setLocation((current) =>
        current && current.x === next.x && current.y === next.y ? current : next,
      );
    };
    place();
    if (row) enter(element, 'pop');
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [pointX, pointY, row]);
  // Opened from the keyboard: focus its first entry once it's placed (a
  // hidden element — while it's measured — can't take focus).
  const placed = location !== null;
  useEffect(() => {
    if (nested && placed && focus) {
      menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }
  }, [nested, placed, focus]);

  const openEntry = open
    ? entries.find((entry) => !entry.separator && entry.label === open.label)
    : undefined;
  const submenu = openEntry && !openEntry.separator ? openEntry.submenu : undefined;
  /** Hovering any other row puts this menu's open submenu away. */
  const shut = () => setOpen(null);

  return (
    <>
      <div
        ref={menu}
        className={nested ? 'board-context-menu submenu' : 'board-context-menu'}
        role="menu"
        aria-label={label}
        // A submenu is measured first (hidden), then placed beside its row.
        style={
          location
            ? { left: location.x, top: location.y }
            : { left: row?.right ?? 0, top: row?.top ?? 0, visibility: 'hidden' }
        }
        onKeyDown={(event) => {
          // Back out of a submenu onto its row. (A text field keeps its keys.)
          if (event.key !== 'ArrowLeft' || !onBack || event.target instanceof HTMLInputElement) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          onBack();
        }}
      >
        {entries.map((entry) =>
          entry.separator ? (
            entry.heading ? (
              <div key={entry.label} className="menu-heading">
                {entry.label}
              </div>
            ) : (
              <hr key={entry.label} className="menu-separator" />
            )
          ) : entry.submenu ? (
            <button
              key={entry.label}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={open?.label === entry.label}
              data-submenu={entry.label}
              className={open?.label === entry.label ? 'open' : undefined}
              disabled={entry.disabled}
              onPointerEnter={(event) => {
                if (open?.label === entry.label) return;
                setOpen({
                  label: entry.label,
                  row: event.currentTarget.getBoundingClientRect(),
                  focus: false,
                });
              }}
              onClick={(event) =>
                setOpen({
                  label: entry.label,
                  row: event.currentTarget.getBoundingClientRect(),
                  focus: event.detail === 0,
                })
              }
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                setOpen({
                  label: entry.label,
                  row: event.currentTarget.getBoundingClientRect(),
                  focus: true,
                });
              }}
            >
              <span>{entry.label}</span>
              {entry.detail && (
                <span className="menu-detail" style={{ fontFamily: entry.font }}>
                  {entry.detail}
                </span>
              )}
              <Icon name="chevronRight" size={15} />
            </button>
          ) : entry.slider ? (
            <div key={entry.label} onPointerEnter={shut}>
              <SliderRow label={entry.label} slider={entry.slider} />
            </div>
          ) : entry.input ? (
            <form
              key={entry.label}
              className="menu-input"
              onSubmit={(event) => {
                event.preventDefault();
                const value = new FormData(event.currentTarget).get('value')?.toString().trim();
                if (!value) return;
                onClose();
                entry.input?.onSubmit(value);
              }}
            >
              <input name="value" aria-label={entry.label} placeholder={entry.input.placeholder} />
            </form>
          ) : entry.choices ? (
            <fieldset key={entry.label} className="menu-choices" onPointerEnter={shut}>
              <legend>{entry.label}</legend>
              {entry.choices.map((choice) => {
                const pick = () => {
                  if (!entry.keepOpen) onClose();
                  choice.action();
                };
                const swatch = choice.swatch !== undefined;
                const checked = choice.active ?? false;
                const named = swatch || choice.icon !== undefined;
                const common = {
                  'aria-label': named ? choice.label : undefined,
                  title: choice.icon ? choice.label : undefined,
                  className: swatch
                    ? `menu-swatch ${choice.swatch === null ? 'none' : ''} ${choice.swatch === 'auto' ? 'auto' : ''}`
                    : choice.apart
                      ? 'apart'
                      : undefined,
                  style: swatch
                    ? {
                        background:
                          choice.swatch && choice.swatch !== 'auto' ? choice.swatch : undefined,
                      }
                    : undefined,
                  onClick: pick,
                };
                return choice.toggle ? (
                  <button
                    key={choice.label}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={checked}
                    {...common}
                  >
                    <ChoiceFace choice={choice} />
                  </button>
                ) : (
                  <button
                    key={choice.label}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    {...common}
                  >
                    <ChoiceFace choice={choice} />
                  </button>
                );
              })}
            </fieldset>
          ) : entry.checked !== undefined ? (
            <div key={entry.label} className="menu-row" onPointerEnter={shut}>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={entry.checked}
                disabled={entry.disabled}
                onClick={() => {
                  if (!entry.keepOpen) onClose();
                  entry.action();
                }}
              >
                <span style={{ fontFamily: entry.font }}>{entry.label}</span>
                <span className="menu-check">
                  {entry.checked && <Icon name="check" size={15} />}
                </span>
              </button>
              {entry.remove && (
                <button
                  type="button"
                  className="menu-remove"
                  aria-label={entry.remove.label}
                  title={entry.remove.label}
                  onClick={entry.remove.action}
                >
                  <Icon name="close" size={13} />
                </button>
              )}
            </div>
          ) : (
            <button
              key={entry.label}
              type="button"
              role="menuitem"
              disabled={entry.disabled}
              onPointerEnter={shut}
              onClick={() => {
                onClose();
                entry.action();
              }}
            >
              <span>{entry.label}</span>
              {entry.shortcut && <kbd>{entry.shortcut}</kbd>}
            </button>
          ),
        )}
      </div>
      {open && submenu && (
        <MenuLevel
          key={open.label}
          label={open.label}
          entries={submenu}
          row={open.row}
          focus={open.focus}
          onClose={onClose}
          onBack={() => {
            setOpen(null);
            menu.current
              ?.querySelector<HTMLButtonElement>(`button[data-submenu="${CSS.escape(open.label)}"]`)
              ?.focus();
          }}
        />
      )}
    </>
  );
}
