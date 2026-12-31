'use client';

import { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { noteMove, onTopOfMove } from '@/lib/list/pending-address';

/** Moves a list to `href`, which changes the parameters `own`; a move still under way keeps its own changes. */
export function useListMove(): (href: string, own: readonly string[]) => void {
  const router = useRouter();
  return useCallback(
    (href, own) => {
      const to = onTopOfMove(href, own);
      noteMove(to);
      router.push(to, { scroll: false });
    },
    [router],
  );
}
