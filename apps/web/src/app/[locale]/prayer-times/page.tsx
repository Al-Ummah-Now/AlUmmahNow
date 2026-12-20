import type { Metadata } from 'next';
import { islamicTranslations } from '@al-ummah/shared-types';
import { PrayerTimesPage } from '@/components/islamic/PrayerTimesCard';

/**
 * Prayer times and Qibla (wiki E21 §4 21.1). Shown only while the admin switch and the viewer's own
 * switch are on (the page renders nothing otherwise); never indexed: it is per viewer.
 */
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  return { title: islamicTranslations(locale).card.title, robots: { index: false, follow: false } };
}

export default function Page() {
  return <PrayerTimesPage />;
}
