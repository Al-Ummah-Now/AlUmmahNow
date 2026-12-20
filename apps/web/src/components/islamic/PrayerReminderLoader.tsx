'use client';

/** On every page, so its code is read only once prayer times are on for this viewer */
import dynamic from 'next/dynamic';
import { useFeatures } from '@/hooks/useFeatures';

const PrayerReminder = dynamic(() => import('./PrayerReminder').then((m) => m.PrayerReminder), { ssr: false });

export function PrayerReminderLoader() {
  const { features } = useFeatures();
  return features.prayerTimes ? <PrayerReminder /> : null;
}
