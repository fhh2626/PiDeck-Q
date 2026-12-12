import { atom } from "jotai";

// Count mounted views per session and per renderer store. A pane and its preview
// can display the same timeline, so unmounting one must not unprotect the other.
export const mountedSessionTimelineCountsAtom = atom<ReadonlyMap<string, number>>(new Map());

export const setSessionTimelineMountedAtom = atom(null, (get, set, input: { sessionId: string; mounted: boolean }) => {
  const current = get(mountedSessionTimelineCountsAtom);
  const count = current.get(input.sessionId) ?? 0;
  if (!input.mounted && count === 0) return;
  const next = new Map(current);
  if (input.mounted) next.set(input.sessionId, count + 1);
  else if (count > 1) next.set(input.sessionId, count - 1);
  else next.delete(input.sessionId);
  set(mountedSessionTimelineCountsAtom, next);
});

/** Preserve mounted entries and fill remaining slots in MRU order without reordering the survivors. */
export function retainSessionMessageCacheIds(
  lru: readonly string[],
  mounted: ReadonlyMap<string, number>,
  limit: number,
): string[] {
  if (mounted.size === 0) return lru.slice(0, limit);
  let unmountedSlots = limit - lru.filter((id) => mounted.has(id)).length;
  return lru.filter((id) => {
    if (mounted.has(id)) return true;
    if (unmountedSlots <= 0) return false;
    unmountedSlots--;
    return true;
  });
}
