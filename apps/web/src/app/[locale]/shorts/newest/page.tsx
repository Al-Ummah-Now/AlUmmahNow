import { redirect } from 'next/navigation';
import { getHomeShorts } from '@/lib/api/shorts';

/** The Shorts button of the bar and the menu: the player at the newest Short this viewer sees; with none, the page of all Shorts. */
export default async function NewestShort({ params }: { params: Promise<{ locale: string }> }) {
  const locale = (await params).locale === 'ar' ? 'ar' : 'en';
  const newest = (await getHomeShorts())?.[0];
  redirect(newest ? `/${locale}/shorts/${encodeURIComponent(newest.id)}` : `/${locale}/shorts`);
}
