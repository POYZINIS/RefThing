/**
 * What of the app lies over a plugin's editor. The editor, when it is live,
 * is a window of the plugin host laid over the board — over everything the
 * page draws there. So before it is placed, the page is asked what it has at
 * each point of a grid over the editor: wherever that is not the board (a
 * toolbar, a menu, a panel, a toast), the editor is cut away and the app
 * shows through.
 */

export type Rect = { x: number; y: number; width: number; height: number };

/** The most points asked about in one look (a large editor gets a coarser
 *  grid, never a slower look). */
const MAX_POINTS = 2400;

export function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

/**
 * Rectangles covering the marked cells of a grid (pure): `marked[row][col]`,
 * cells `cell` px square from `origin`. Runs along a row that repeat in the
 * rows below become one rectangle. Each is grown by `grow` px all round, so
 * an edge that fell between two points is still inside.
 */
export function mergeCells(
  marked: readonly (readonly boolean[])[],
  cell: number,
  origin: { x: number; y: number },
  grow = 0,
): Rect[] {
  const done: Rect[] = [];
  // Runs still growing downwards, by their span.
  let open = new Map<string, { from: number; to: number; top: number }>();
  const close = (run: { from: number; to: number; top: number }, bottom: number) =>
    done.push({
      x: origin.x + run.from * cell - grow,
      y: origin.y + run.top * cell - grow,
      width: (run.to - run.from) * cell + grow * 2,
      height: (bottom - run.top) * cell + grow * 2,
    });
  for (let row = 0; row <= marked.length; row += 1) {
    const cells = marked[row] ?? [];
    const next = new Map<string, { from: number; to: number; top: number }>();
    for (let col = 0; col < cells.length; col += 1) {
      if (!cells[col]) continue;
      const from = col;
      while (col < cells.length && cells[col]) col += 1;
      const key = `${from}:${col}`;
      next.set(key, open.get(key) ?? { from, to: col, top: row });
    }
    for (const [key, run] of open) if (!next.has(key)) close(run, row);
    open = next;
  }
  return done;
}

/**
 * The parts of `area` (client px) where something of the page other than
 * the board is on top. `isBoard`: is this element the board, or something
 * that belongs on it?
 */
export function coveredParts(
  area: Rect,
  isBoard: (element: Element) => boolean,
  cell = 24,
): Rect[] {
  if (area.width <= 0 || area.height <= 0) return [];
  let step = cell;
  while (Math.ceil(area.width / step) * Math.ceil(area.height / step) > MAX_POINTS) step *= 1.5;
  const cols = Math.ceil(area.width / step);
  const rows = Math.ceil(area.height / step);
  const marked: boolean[][] = [];
  let any = false;
  for (let row = 0; row < rows; row += 1) {
    const line: boolean[] = [];
    for (let col = 0; col < cols; col += 1) {
      const x = Math.min(area.x + area.width - 1, area.x + (col + 0.5) * step);
      const y = Math.min(area.y + area.height - 1, area.y + (row + 0.5) * step);
      const element = document.elementFromPoint(x, y);
      const covered = element !== null && !isBoard(element);
      line.push(covered);
      any ||= covered;
    }
    marked.push(line);
  }
  // Half a cell more all round: an edge is somewhere between two points.
  return any ? mergeCells(marked, step, { x: area.x, y: area.y }, step / 2) : [];
}
