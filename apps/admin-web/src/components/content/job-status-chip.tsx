'use client';

import type { AdminJob } from '@/lib/api/content-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { Chip } from './parts';
import { isActiveJob, jobTone } from './job-helpers';

export function JobStatusChip({ job }: { job: Pick<AdminJob, 'status'> }) {
  const { t } = useLanguage();
  // A chip names the state; it must not read like a button. A failed job is retried by a person (Retry,
  // Rebuild), and one that retries on its own is 'retrying'.
  const label = t(`jobs.statuses.${job.status}` as MessageKey);
  return (
    <Chip tone={jobTone(job.status)} testId="job-status" help="operations.job-status">
      {isActiveJob(job) && <span aria-hidden="true" className="me-1 inline-block h-2 w-2 rounded-full bg-current animate-pulse" />}
      {label}
    </Chip>
  );
}
