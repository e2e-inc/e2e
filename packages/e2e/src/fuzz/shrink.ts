export async function shrink<T>(
  items: readonly T[],
  reproduces: (candidate: readonly T[]) => Promise<boolean>,
  expired: () => boolean,
): Promise<readonly T[]> {
  if (items.length === 0 || expired()) return items;
  if (await reproduces([])) return [];

  let best = items;
  let parts = 2;
  while (best.length > 1) {
    const width = Math.ceil(best.length / parts);
    const previous = best;
    for (let start = 0; start < best.length; start += width) {
      if (expired()) return best;
      const candidate = [...best.slice(0, start), ...best.slice(start + width)];
      if (await reproduces(candidate)) {
        best = candidate;
        parts = Math.max(2, parts - 1);
        break;
      }
    }
    if (best === previous) {
      if (width === 1) break;
      parts = Math.min(best.length, parts * 2);
    }
  }
  return best;
}
