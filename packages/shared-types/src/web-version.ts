export const UPDATE_CHECK_MS = 5 * 60_000;
export const UPDATE_SNOOZE_MS = 30 * 60_000;
export type UpdateSnooze = { version: string; until: number };

export function visibleUpdate(loaded: string, deployed: string | null, snooze: UpdateSnooze | null, now: number): string | null {
  if (!deployed || deployed === loaded) return null;
  return snooze?.version === deployed && snooze.until > now ? null : deployed;
}
