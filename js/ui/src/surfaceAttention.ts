/** Attention belongs to this viewer. A repeated Wayland activation or
 * terminal bell must never move focus, dismiss a menu, or restart a timer.
 * Preserve identity on repeats so a noisy client cannot churn the layout. */
export function updateAttention(
  prev: ReadonlySet<string>,
  target: string,
  requested: boolean,
): ReadonlySet<string> {
  if (prev.has(target) === requested) return prev;
  const next = new Set(prev);
  if (requested) next.add(target);
  else next.delete(target);
  return next;
}

/** Focus answers a request. Closing the terminal or window retires it. */
export function settleAttention(
  prev: ReadonlySet<string>,
  onTop: string | null,
  isLive: (assignment: string) => boolean,
): ReadonlySet<string> {
  let next: Set<string> | null = null;
  for (const assignment of prev) {
    if (assignment !== onTop && isLive(assignment)) continue;
    next ??= new Set(prev);
    next.delete(assignment);
  }
  return next ?? prev;
}
