import type { CaptionVersion } from '@al-ummah/shared-types';

/** A caption version as the API lists it; `n` is its number and makes its id. */
export const version = (n: number, over: Partial<CaptionVersion> = {}): CaptionVersion => ({
  id: `cv_${String(n).padStart(26, '0')}`,
  number: n,
  videoId: 'v1',
  language: 'ar',
  kind: 'transcribe',
  version: 1,
  state: 'ready',
  edited: false,
  cues: 42,
  pendingQuran: 0,
  linesNeedingReview: 0,
  createdAt: `2026-12-${String(n).padStart(2, '0')}T12:00:00Z`,
  updatedAt: `2026-12-${String(n).padStart(2, '0')}T12:00:00Z`,
  published: false,
  ...over,
});

export const usage = (over: Record<string, unknown> = {}) => ({
  period: '2026-11', resetsAt: '2026-12-01T00:00:00.000Z', unlimited: false, via: 'tier', tierMinutes: 120, monthGranted: 0, monthLimit: 120,
  monthUsed: 34, packsRemaining: 0, overdraft: 0, held: 0, remaining: 86, warning: false, ...over,
});

export const job = (over: Record<string, unknown> = {}) => ({
  id: 'j1', videoId: 'v1', kind: 'transcribe', language: 'ar', status: 'transcribing', progress: { done: 3, total: 7 }, minutesReserved: 17,
  minutesCharged: null, waived: false, error: null, createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z', finishedAt: null, ...over,
});
