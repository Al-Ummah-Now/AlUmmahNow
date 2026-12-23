/** Server: where an admin opens one caption job: its details on the jobs dashboard, or the caption jobs list while that is off. Null when they may open neither. */
import { visibleSubPages, type NavAccess } from '@/components/shell/nav-model';
import { jobsHref } from './query';
import { jobsDashboardOn } from './switch';

export async function captionJobHref(access: NavAccess): Promise<((jobId: string) => string) | null> {
  if (access.reviewOnly || !visibleSubPages('/operations', access).some((p) => p.id === 'caption-jobs')) return null;
  return (await jobsDashboardOn()) ? (jobId) => jobsHref({ job: `caption:${jobId}` }) : () => '/operations/caption-jobs?filter=all';
}
