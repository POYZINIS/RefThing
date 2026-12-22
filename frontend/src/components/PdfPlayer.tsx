import { useEffect, useRef, useState } from 'react';
import type { ViewportState } from '@/canvas/BoardCanvas';
import type { SpriteNode } from '@/canvas/nodes/types';
import { pageLabel, turnPage } from '@/pdf/pages';
import { Icon } from '@/ui/Icon';
import { useProximityReveal } from '@/ui/useProximityReveal';
import { COMPACT, Control, Scrubber, SECTION_REVEAL_PX, sectionLayout } from './MediaPlayer';

/**
 * A PDF's page bar, for the lone selected PDF: the page before, which page
 * it is (click it to type one), the page after and — for a document of more
 * than two pages — a bar to run through them. The video bar's look, coming
 * up as one section while the pointer is over the item. The page itself is
 * drawn on the canvas; this only says which.
 */
export function PdfPlayer({
  node,
  viewport,
  pages,
  askPage,
  onPage,
  onMenu,
}: {
  node: SpriteNode;
  viewport: ViewportState;
  /** The document's page count (null until it has opened). */
  pages: number | null;
  /** Counts "Go to Page…" asks (the menu's): each opens the page field. */
  askPage: number;
  onPage: (page: number) => void;
  onMenu: (client: { x: number; y: number }) => void;
}) {
  const [scrubbing, setScrubbing] = useState(false);
  const [typing, setTyping] = useState(false);
  const zone = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const shown = useProximityReveal([zone, controls], scrubbing || typing, SECTION_REVEAL_PX);
  // Only asks made while this bar is up open the field.
  const asked = useRef(askPage);
  useEffect(() => {
    if (askPage === asked.current) return;
    asked.current = askPage;
    setTyping(true);
  }, [askPage]);

  if (!pages) return null;
  const page = Math.min(node.pdf?.page ?? 1, pages);
  const layout = sectionLayout(node, viewport, COMPACT.video);
  const go = (next: number) => {
    const clamped = turnPage(next, 0, pages);
    if (clamped !== page) onPage(clamped);
  };
  const label = pageLabel(page, pages);

  return (
    <>
      <div ref={zone} className="media-zone" style={layout.frame} />
      <div
        ref={controls}
        className={`media-controls video pdf ${layout.compact ? 'compact' : ''}`}
        data-revealed={shown}
        style={layout.controls}
      >
        <Control className="media-bar" onMenu={onMenu}>
          <button
            className="media-button flat"
            type="button"
            aria-label="Previous page"
            title="Previous page"
            disabled={page <= 1}
            onClick={() => go(page - 1)}
          >
            <Icon name="previousPage" size={15} />
          </button>
          {pages > 2 ? (
            <Scrubber
              fraction={(page - 1) / (pages - 1)}
              rotation={node.rotation}
              label="Page"
              step={1 / (pages - 1)}
              valueText={`Page ${label}`}
              onSeek={(to) => go(1 + Math.round(Math.min(1, Math.max(0, to)) * (pages - 1)))}
              onScrub={setScrubbing}
            />
          ) : (
            <span className="media-spacer" />
          )}
          {typing ? (
            <input
              className="pdf-page-input"
              type="number"
              min={1}
              max={pages}
              defaultValue={page}
              aria-label={`Page (1 to ${pages})`}
              // biome-ignore lint/a11y/noAutofocus: opened by a click on the page number, to type one
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape') setTyping(false);
                if (event.key !== 'Enter') return;
                const typed = Number.parseInt(event.currentTarget.value, 10);
                if (Number.isFinite(typed)) go(typed);
                setTyping(false);
              }}
              onBlur={() => setTyping(false)}
            />
          ) : (
            <button
              className="media-time pdf-page"
              type="button"
              title="Go to page…"
              aria-label={`Page ${label}. Go to page…`}
              onClick={() => setTyping(true)}
            >
              {label}
            </button>
          )}
          <button
            className="media-button flat"
            type="button"
            aria-label="Next page"
            title="Next page"
            disabled={page >= pages}
            onClick={() => go(page + 1)}
          >
            <Icon name="nextPage" size={15} />
          </button>
        </Control>
      </div>
    </>
  );
}
