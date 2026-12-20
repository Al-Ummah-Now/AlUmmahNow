import { redirect } from 'next/navigation';
import { requireTab } from '@/lib/area-access';
import { CaptionSettingsTab } from '@/components/captions/CaptionSettingsView';
import { CaptionsAnchorRedirect } from './AnchorRedirect';
import { anchorRedirect } from './tabs';

export const dynamic = 'force-dynamic';

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Captions & translation › Budget & usage, the area's own page: the caption budget and its daily share, today's
 * allowance and spend, the jobs waiting for it, and the last 30 days of translations. A link to a section that moved
 * to another tab (`?focus=caption-deepl`, from before the split) is sent there; the browser keeps its #hash.
 */
export default async function CaptionBudgetPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const raw = await searchParams;
  const focus = typeof raw.focus === 'string' ? raw.focus : null;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) if (typeof value === 'string') query.set(key, value);
  const target = anchorRedirect(focus, query.toString());
  if (target) redirect(target.split('#')[0]!);
  if (!(await requireTab('/captions-settings', 'budget'))) return null;
  return (
    <>
      <CaptionsAnchorRedirect />
      <CaptionSettingsTab tab="budget" />
    </>
  );
}
