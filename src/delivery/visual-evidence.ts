/** Bounded temporal screenshot evidence shared by delivery and verification. */
export const TEMPORAL_PER_PAGE = 4;
export const TEMPORAL_TOTAL = 12;

/** Keep menu context and an evenly spaced temporal sequence, including the last frame. */
export function selectTemporalScreenshots(screenshots: readonly string[], max = 6): string[] {
  const unique = [...new Set(screenshots.filter(Boolean))];
  const limit = Math.max(1, Math.floor(max));
  if (unique.length <= limit) return unique;
  const menu = unique.find((path) => /-menu\.[^.]+$/i.test(path));
  const timed = unique.filter((path) => path !== menu);
  const slots = Math.max(1, limit - (menu ? 1 : 0));
  const selected: string[] = [];
  for (let i = 0; i < slots; i++) {
    const index = slots === 1 ? timed.length - 1 : Math.round((i * (timed.length - 1)) / (slots - 1));
    const path = timed[index];
    if (path && !selected.includes(path)) selected.push(path);
  }
  // Rounding can duplicate an index on a very small cap; fill forward if needed.
  for (const path of timed) {
    if (selected.length >= slots) break;
    if (!selected.includes(path)) selected.push(path);
  }
  selected.sort((a, b) => timed.indexOf(a) - timed.indexOf(b));
  return menu ? [menu, ...selected].slice(0, limit) : selected.slice(0, limit);
}

/** Allocate the total cap fairly, preserving each included page's temporal endpoints. */
export function selectTemporalEvidence(
  pages: readonly (readonly string[])[],
  perPage = TEMPORAL_PER_PAGE,
  total = TEMPORAL_TOTAL,
): string[] {
  const totalCap = Math.floor(total);
  if (pages.length === 0 || totalCap <= 0) return [];
  const included = pages.slice(0, totalCap);
  const pageCap = Math.max(1, Math.floor(perPage));
  if (included.length === 1) {
    const only = included[0] ?? [];
    if (totalCap === 1) {
      const timed = only.filter((path) => !/-menu.[^.]+$/i.test(path));
      return timed.length > 0 ? [timed[timed.length - 1]!] : only.slice(-1);
    }
    return selectTemporalScreenshots(only, Math.min(pageCap, totalCap));
  }
  const selected = included.map((shots) => selectTemporalScreenshots(shots, pageCap));
  const result: string[] = [];
  const counts = included.map(() => 0);
  // Reserve a playing/final frame for every included page before any extras.
  included.forEach((shots, index) => {
    const timed = shots.filter((path) => !/-menu.[^.]+$/i.test(path));
    const final = timed[timed.length - 1] ?? shots[shots.length - 1];
    if (final) {
      result.push(final);
      counts[index] = 1;
    }
  });
  for (let frame = 0; frame < pageCap && result.length < totalCap; frame++) {
    selected.forEach((shots, index) => {
      const path = shots[frame];
      if (path && counts[index]! < pageCap && result.length < totalCap && !result.includes(path)) {
        result.push(path);
        counts[index]!++;
      }
    });
  }
  return result;
}
