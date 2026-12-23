'use client';

/** RowActions wired to the API. */
import type { ComponentProps } from 'react';
import { reviewAiSignal, setAiSignalVisibility } from '@/lib/api/admin';
import { RowActions } from './RowActions';

export function RowActionsApi({ item }: Pick<ComponentProps<typeof RowActions>, 'item'>) {
  return <RowActions item={item} review={(id, verdict) => reviewAiSignal(id, verdict)} setHidden={(id, hidden) => setAiSignalVisibility(id, hidden)} />;
}
