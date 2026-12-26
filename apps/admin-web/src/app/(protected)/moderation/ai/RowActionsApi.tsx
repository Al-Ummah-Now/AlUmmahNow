'use client';

/** RowActions wired to the API. */
import type { ComponentProps } from 'react';
import { markAiMissed, reviewAiSignal, setAiSignalVisibility } from '@/lib/api/admin';
import { RowActions } from './RowActions';

export function RowActionsApi({ item, viewerId }: Pick<ComponentProps<typeof RowActions>, 'item' | 'viewerId'>) {
  return (
    <RowActions
      item={item}
      viewerId={viewerId}
      review={(id, verdict, restore) => reviewAiSignal(id, verdict, undefined, restore)}
      setHidden={(id, hidden) => setAiSignalVisibility(id, hidden)}
      markMissed={(id, category) => markAiMissed(id, category)}
    />
  );
}
