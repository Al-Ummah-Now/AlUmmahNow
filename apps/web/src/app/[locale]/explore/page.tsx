import { getFeatured } from '@/lib/api/featured';
import { withinBudget } from '@/lib/ssr/first-data';
import { stableImages } from '@/lib/ssr/stable-images';
import ExplorePageClient from './ExplorePageClient';

/**
 * Explore (client, ExplorePageClient.tsx). The featured video is read here, as the viewer, as on the home page: its
 * title has its real height from the first paint, so nothing under it moves when it is known.
 */
export default async function ExplorePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const featured = await withinBudget(() => getFeatured('explore', locale === 'ar' ? 'ar' : 'en'));
  // null = none qualifies; undefined = not read, or with an image only the viewer may see: the client asks
  const stable = featured ? stableImages(featured.video) : undefined;
  return <ExplorePageClient initialFeatured={stable && !stable.partial ? stable.value : undefined} />;
}
