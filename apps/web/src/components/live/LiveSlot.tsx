'use client';

import type { ReactNode } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import type { SteadyStreams } from '@/hooks/useSteadyStreams';

/**
 * The place of a row of live cards: always there, hidden while it is empty. After the last stream is over its
 * space stays, with a line saying so, until it is out of view (hooks/useSteady.ts).
 */
export function LiveSlot({ row, children }: { row: Pick<SteadyStreams<unknown>, 'slot' | 'shown' | 'space'>; children: ReactNode }) {
  const { t } = useLanguage();
  const over = row.shown.length === 0 && !!row.space;
  return (
    // flow-root: the space includes the row's margins
    <div ref={row.slot} hidden={row.shown.length === 0 && !over} className={over ? 'grid place-items-center' : 'flow-root'} style={over ? { minHeight: row.space } : undefined}>
      {over
        ? <p role="status" className="street-plate text-sm text-[var(--fanous-color-text-secondary)]" data-testid="live-over">{t.explore.liveOver}</p>
        : children}
    </div>
  );
}
