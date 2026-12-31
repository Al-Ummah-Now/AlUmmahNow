/** /{locale}/shorts: every Short as tall cards, newest first ("See all" on Home). One Short is /shorts/{id}. */
import type { Metadata } from 'next';
import { getShortsPage } from '@/lib/api/shorts';
import { getTranslations } from '@/lib/i18n/utils/getTranslations';
import { listPageMetadata } from '@/lib/seo/structured-data';
import { withinBudget } from '@/lib/ssr/first-data';
import { stableImages } from '@/lib/ssr/stable-images';
import { AllShorts } from '@/components/shorts/AllShorts';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = getTranslations(locale === 'ar' ? 'ar' : 'en');
  return listPageMetadata(locale, '/shorts', t.rails.shorts, t.rails.shortsDescription);
}

export default async function ShortsPage() {
  const first = await withinBudget(() => getShortsPage());
  const stable = first ? stableImages(first) : undefined;
  return <AllShorts initialPage={stable && { ...stable.value, partial: stable.partial }} />;
}
