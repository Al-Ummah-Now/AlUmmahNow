import { WatchSkeletonSlot } from '@/components/video/WatchSkeletonSlot';
import { xPlayerPageMetadata } from '@/lib/embed/x-player-page';

/** The X player card on the ?card=player variant ("Share to X"); the layout has the rest. */
export function generateMetadata({ params, searchParams }: {
  params: Promise<{ id: string; locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return xPlayerPageMetadata(params, searchParams);
}

/**
 * The Short's server placeholder, shown until its details load (the viewer is in the shorts layout).
 * `short`: the player box is the vertical frame even when the video's size is unknown (#1208).
 */
export default async function ShortPage({ params }: { params: Promise<{ id: string; locale: string }> }) {
  const { id, locale } = await params;
  return <WatchSkeletonSlot id={id} locale={locale} short />;
}
