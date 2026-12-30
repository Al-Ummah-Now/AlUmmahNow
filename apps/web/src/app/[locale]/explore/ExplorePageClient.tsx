'use client';

import React, { Suspense } from 'react';
import Explore from '@/components/explore';
import ExploreRTL from '@/components/explore/rtl';
import { useLanguage } from '@/hooks/useLanguage';
import type { VideoObject } from '@/interfaces';

/**
 * /[locale]/explore - Explore page (Story 29.7): trending by language,
 * categories, live now, new channels and config-driven seasonal rails.
 */
export default function ExplorePageClient({ initialFeatured }: { initialFeatured?: VideoObject | null }) {
  const { isRTL } = useLanguage();
  return (
    <Suspense fallback={null}>
      {isRTL ? <ExploreRTL initialFeatured={initialFeatured} /> : <Explore initialFeatured={initialFeatured} />}
    </Suspense>
  );
}
