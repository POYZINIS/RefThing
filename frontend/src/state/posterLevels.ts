import type { BoardSnapshot } from '@/api/client';

/**
 * A board fetch the server answered before a poster finished can land after
 * the socket has already announced that poster (`poster_ready` is not
 * replayed like board changes). Applied as it is, it would take the poster
 * back and leave the item a card until a reload.
 *
 * A blob's ready levels only ever grow, so whatever the open snapshot
 * already knows is kept: `fetched` with, for each blob both have, the levels
 * only `current` has. What `fetched` says about a level it does have wins
 * (it may carry a newer revision). Another board's snapshot is no evidence.
 */
export function keepReadyLevels(
  fetched: BoardSnapshot,
  current: BoardSnapshot | null,
): BoardSnapshot {
  if (!current || current.board.id !== fetched.board.id) return fetched;
  const known = new Map(current.blobs.map((blob) => [blob.hash, blob.levels]));
  let kept = false;
  const blobs = fetched.blobs.map((blob) => {
    const had = known.get(blob.hash);
    if (!had) return blob;
    const missing = Object.entries(had).filter(([name]) => !(name in blob.levels));
    if (missing.length === 0) return blob;
    kept = true;
    return { ...blob, levels: { ...Object.fromEntries(missing), ...blob.levels } };
  });
  return kept ? { ...fetched, blobs } : fetched;
}
