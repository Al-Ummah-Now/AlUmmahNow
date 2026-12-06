/**
 * The daily rate a month-end projection carries forward, robust to a one-time burst
 * (TRANSCODE-COST, 2026-12-06: the 12-01 bulk import, $104 of Containers in a day, carried
 * forward at the 7-day mean projected $583 for the month).
 *
 * A burst is the single largest day of the window when it is more than BURST_FACTOR times every
 * other day. Only one day is ever left out, and only when another day has usage: a product whose
 * usage has just started (0, 0, 0, 300K) is not a burst, so a new steady cost is never hidden;
 * two similar busy days are a pattern, not a burst.
 */
export const BURST_FACTOR = 3;

/** Index of the window's one-time burst, or -1. */
export function burstIndex(values: readonly number[]): number {
  if (values.length < 3) return -1;
  let top = 0;
  for (let i = 1; i < values.length; i++) if (values[i]! > values[top]!) top = i;
  const max = values[top]!;
  let second = 0;
  for (let i = 0; i < values.length; i++) if (i !== top && values[i]! > second) second = values[i]!;
  return max > 0 && second > 0 && max > BURST_FACTOR * second ? top : -1;
}

/** The window's mean daily value without its one-time burst (the plain mean when there is none). */
export function steadyMean(values: readonly number[]): number {
  if (!values.length) return 0;
  const skip = burstIndex(values);
  const kept = skip < 0 ? values : values.filter((_, i) => i !== skip);
  return kept.reduce((s, v) => s + v, 0) / kept.length;
}
