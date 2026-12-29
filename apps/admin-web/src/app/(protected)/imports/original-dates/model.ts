import { ORIGINAL_DATE_LISTS, type OriginalDateList, type OriginalDatesRun } from '@al-ummah/shared-types';
import type { MessageKey } from '@/i18n/translate';
import { isJobActive } from '@/lib/admin-jobs';

/** What the admin may do now. Nothing while a step is at work; a failed or stopped apply can be undone as far as it got. */
export function originalDatesSteps(run: OriginalDatesRun | null): { check: boolean; apply: boolean; undo: boolean } {
  if (!run) return { check: true, apply: false, undo: false };
  if (isJobActive(run.job.status)) return { check: false, apply: false, undo: false };
  return { check: true, apply: run.phase === 'check' && run.job.status === 'succeeded', undo: run.phase === 'apply' && run.changed > 0 };
}

const PHASES = {
  check: { active: 'checking', succeeded: 'checked', stopped: 'checkStopped' },
  apply: { active: 'applying', succeeded: 'applied', stopped: 'applyStopped' },
  undo: { active: 'undoing', succeeded: 'undone', stopped: 'undoStopped' },
} as const;

/** The sentence for where the run is, and the number it names. */
export function originalDatesStatus(run: OriginalDatesRun): { key: MessageKey; count: number } {
  const { status } = run.job;
  let state: string = PHASES[run.phase][isJobActive(status) ? 'active' : status === 'succeeded' ? 'succeeded' : 'stopped'];
  let count = run.phase === 'check' ? run.counts.change : run.phase === 'apply' ? run.changed : run.restored;
  if (state === 'checked' && count === 0) state = 'nothing';
  if (state === 'checking') count = run.total;
  return { key: `imports.originalDates.status.${state}` as MessageKey, count };
}

/** How many videos each list has. */
export function originalDatesLists(run: OriginalDatesRun): Array<{ list: OriginalDateList; count: number }> {
  return ORIGINAL_DATE_LISTS.map((list) => ({ list, count: list === 'kept' ? run.kept : run.counts[list] }));
}
