'use client';

import type { JobSummary } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { kindText, phaseText, reasonText } from '@/lib/jobs/words';

export const panelClass = 'rounded-lg border border-border bg-surface';

/** What a job is called: its item's title, or its kind when it has none */
export function useJobNames(job: JobSummary): { title: string; under: string } {
  const { t } = useLanguage();
  const kind = kindText(t, job.kind);
  const title = job.item?.title ?? null;
  return { title: title ?? kind, under: [title ? kind : null, job.channel?.name].filter(Boolean).join(t('common.sep')) };
}

/** Why it is where it is: the reason, else the step it is at */
export function whyText(t: ReturnType<typeof useLanguage>['t'], job: Pick<JobSummary, 'reason' | 'phase' | 'state'>): string | null {
  if (job.reason) return reasonText(t, job.reason);
  return job.phase && (job.state === 'running' || job.state === 'waiting') ? phaseText(t, job.phase) : null;
}
