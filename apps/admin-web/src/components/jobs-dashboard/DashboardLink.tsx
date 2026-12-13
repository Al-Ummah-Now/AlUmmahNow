/** On a page that knows one family of jobs: the way to the same jobs on the live dashboard, while it is on. */
import type { JobPipeline } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { linkClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { jobsHref } from '@/lib/jobs/query';
import { jobsDashboardOn } from '@/lib/jobs/switch';

export async function DashboardLink({ pipeline, className = '' }: { pipeline: JobPipeline; className?: string }) {
  if (!(await jobsDashboardOn())) return null;
  const { t } = await getI18n();
  return (
    <Link href={jobsHref({ pipeline })} className={`${linkClass} ${className}`} data-testid="jobs-dashboard-link">
      {t('jobsDash.seeLive')}
    </Link>
  );
}
