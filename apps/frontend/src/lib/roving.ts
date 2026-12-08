/* Roving-tabindex arrow navigation.
 *
 * 06-polish.md §6.2 asks for the same keyboard contract in four places — the
 * Segmented control, RadioCard groups, the settings rail and the sidebar session
 * list: one tab stop for the group, arrows move, selection wraps, disabled items
 * are skipped. This is the only copy of that arithmetic.
 */

/** Index of the next enabled item `delta` steps from `from`, wrapping. `-1` if none. */
export function rovingNext(
  items: readonly { disabled?: boolean }[],
  from: number,
  delta: 1 | -1,
): number {
  const n = items.length;
  if (n === 0) return -1;
  // `from` may be -1 when nothing is selected yet; step 1 then lands on 0 going
  // forward and on the last item going backward.
  for (let step = 1; step <= n; step += 1) {
    const index = (((from + delta * step) % n) + n) % n;
    if (!items[index]?.disabled) return index;
  }
  return -1;
}

/** Maps a key event to a direction, or null when the key is not ours to handle. */
export function rovingDirection(key: string): 1 | -1 | null {
  if (key === "ArrowRight" || key === "ArrowDown") return 1;
  if (key === "ArrowLeft" || key === "ArrowUp") return -1;
  return null;
}
