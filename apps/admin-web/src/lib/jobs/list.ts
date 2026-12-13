/** The list keeps its order while someone reads it; new jobs wait behind "Show new jobs". */
import type { JobsPage, JobSummary } from '@al-ummah/shared-types';

export interface ShownJobs {
  rows: JobSummary[];
  total: number | null;
  nextCursor: string | null;
  /** The fresh first page, when it has jobs the list does not show yet */
  waiting: JobsPage | null;
}

export const fromPage = (page: JobsPage): ShownJobs => ({ rows: page.jobs, total: page.total, nextCursor: page.nextCursor, waiting: null });

/** `hold`: the admin is in the list, so rows change in place and none moves */
export function refreshJobs(shown: ShownJobs | null, page: JobsPage, hold: boolean): ShownJobs {
  if (!shown || !hold || !shown.rows.length) return fromPage(page);
  const fresh = new Map(page.jobs.map((j) => [j.id, j]));
  const known = new Set(shown.rows.map((j) => j.id));
  return {
    rows: shown.rows.map((j) => fresh.get(j.id) ?? j),
    total: page.total,
    nextCursor: shown.nextCursor,
    waiting: page.jobs.some((j) => !known.has(j.id)) ? page : null,
  };
}

export function appendJobs(shown: ShownJobs, page: JobsPage): ShownJobs {
  const known = new Set(shown.rows.map((j) => j.id));
  return { ...shown, rows: [...shown.rows, ...page.jobs.filter((j) => !known.has(j.id))], nextCursor: page.nextCursor };
}
export const newJobs = (shown: ShownJobs): number => {
  const known = new Set(shown.rows.map((j) => j.id));
  return shown.waiting?.jobs.filter((j) => !known.has(j.id)).length ?? 0;
};
