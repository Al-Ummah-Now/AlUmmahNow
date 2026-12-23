'use client';

/** RowActions wired to the API. */
import type { ComponentProps } from 'react';
import { markAiMissed, reviewAiSignal, setAiSignalVisibility } from '@/lib/api/admin';
import { RowActions } from './RowActions';

export function RowActionsApi({ item }: Pick<ComponentProps<typeof RowActions>, 'item'>) {
  return (
    <RowActions
      item={item}
      review={(id, verdict, restore) => reviewAiSignal(id, verdict, undefined, restore)}
      setHidden={(id, hidden) => setAiSignalVisibility(id, hidden)}
      markMissed={(id, category) => markAiMissed(id, category)}
    />
  );
}
