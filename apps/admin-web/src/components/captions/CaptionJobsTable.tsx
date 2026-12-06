'use client';

import Link from '@/components/AppLink';
import type { CaptionJobRow } from '@/lib/api/captions';
import { useLanguage } from '@/i18n/I18nProvider';
import { LocalTime } from '@/components/LocalTime';
import { UserName } from '@/components/audit/UserName';
import { languageName } from './TargetLanguages';

/** Caption jobs: video, kind and languages, who asked (or "automatic"), status and the last change. */
export function CaptionJobsTable({ items }: { items: CaptionJobRow[] }) {
  const { t, locale } = useLanguage();
  if (!items.length) return <p className="text-sm text-fg-muted" data-testid="caption-jobs-empty">{t('captionWaitingJobs.empty')}</p>;
  const job = (j: CaptionJobRow) =>
    j.kind === 'translate'
      ? t('captionWaitingJobs.kindTranslate', { from: languageName(j.sourceLanguage ?? '', locale), to: languageName(j.language, locale) })
      : t('captionWaitingJobs.kindTranscribe', { language: languageName(j.language, locale) });
  const who = (j: CaptionJobRow) => (j.automatic ? t('captionWaitingJobs.automatic') : <UserName id={j.requestedBy} showEmail={false} />);
  const video = (j: CaptionJobRow) => (
    <Link href={`/videos/${encodeURIComponent(j.videoId)}`} className="font-mono text-xs text-accent underline underline-offset-2" dir="ltr">{j.videoId}</Link>
  );
  return (
    <>
    {/* Phone: one block per job, so the status is never cut off */}
    <ul className="divide-y divide-border sm:hidden" data-testid="caption-jobs-list">
      {items.map((j) => (
        <li key={j.id} className="py-3 text-sm" data-testid="caption-job-item" data-status={j.status}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="font-medium text-fg">{job(j)}</span>
            <span className="text-fg">{t(`captionWaitingJobs.status_${j.status}` as never)}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-fg-muted">
            {video(j)}
            <span>{who(j)}</span>
            <LocalTime value={j.updatedAt} withTime />
          </div>
        </li>
      ))}
    </ul>
    <div className="hidden overflow-x-auto sm:block">
      <table className="w-full text-sm" data-testid="caption-jobs">
        <thead>
          <tr className="text-fg-muted">
            <th scope="col" className="py-2 pe-4 text-start font-medium">{t('captionWaitingJobs.video')}</th>
            <th scope="col" className="py-2 pe-4 text-start font-medium">{t('captionWaitingJobs.kind')}</th>
            <th scope="col" className="py-2 pe-4 text-start font-medium">{t('captionWaitingJobs.requestedBy')}</th>
            <th scope="col" className="py-2 pe-4 text-start font-medium">{t('captionWaitingJobs.status')}</th>
            <th scope="col" className="py-2 text-start font-medium">{t('captionWaitingJobs.updated')}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((j) => (
            <tr key={j.id} className="border-t border-border" data-testid="caption-job-row" data-status={j.status}>
              <td className="py-2 pe-4">
                {video(j)}
              </td>
              <td className="py-2 pe-4 text-fg">
                {job(j)}
              </td>
              <td className="py-2 pe-4 text-fg">{who(j)}</td>
              <td className="py-2 pe-4 text-fg">{t(`captionWaitingJobs.status_${j.status}` as never)}</td>
              <td className="py-2 text-fg-muted"><LocalTime value={j.updatedAt} withTime /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </>
  );
}
