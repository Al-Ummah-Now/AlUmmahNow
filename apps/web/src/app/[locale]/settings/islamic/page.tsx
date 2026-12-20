/**
 * Settings → Islamic features (/en/settings/islamic, /ar/settings/islamic; wiki E21, UNIFY §1).
 *
 * Its own page, opened from the "Islamic features" row next to Notifications: the master switch at
 * the top and the sub-rows under it. Available signed out too: the choices live on this device.
 * Not found while every admin switch of the group is off.
 */

'use client';

import { notFound } from 'next/navigation';
import { IslamicSettingsSection } from '@/components/islamic/IslamicSettingsSection';
import { useFeatures } from '@/hooks/useFeatures';
import { useIslamic } from '@/lib/islamic/useIslamic';

export default function IslamicSettingsPage() {
  const { ready } = useFeatures();
  const { available } = useIslamic();
  if (ready && !available) notFound();
  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto max-w-3xl px-4 py-6 md:py-8">
        {/* A plain wrapper: the theme flattens a page container's first rounded child (its heading
            plate), and this card must keep its surface */}
        <div>
          <IslamicSettingsSection />
        </div>
      </div>
    </div>
  );
}
