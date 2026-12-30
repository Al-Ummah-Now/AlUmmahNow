'use client';

import { useLanguage } from '@/hooks/useLanguage';

/** In the place a stream left, until it is out of view (hooks/useSteady.ts, useSteadyList.ts) */
export function LiveOver() {
  const { t } = useLanguage();
  return <p role="status" className="street-plate text-sm text-[var(--fanous-color-text-secondary)]" data-testid="live-over">{t.explore.liveOver}</p>;
}
