import { redirect } from 'next/navigation';
import { getHomeShorts } from '@/lib/api/shorts';
import { withinBudget } from '@/lib/ssr/first-data';

/** The Shorts button of the bar and the menu: the player at the newest Short this viewer sees; with none, or when
 * the API is slow, the page of all Shorts, which loads the list itself. */
export default async function NewestShort({ params }: { params: Promise<{ locale: string }> }) {
  const locale = (await params).locale === 'ar' ? 'ar' : 'en';
  const newest = (await withinBudget(() => getHomeShorts()))?.[0];
  redirect(newest ? `/${locale}/shorts/${encodeURIComponent(newest.id)}` : `/${locale}/shorts`);
}
