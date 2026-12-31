'use client';

import { useCallback, useEffect, useRef, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { endMove, noteMove, onTopOfMove, type Move } from '@/lib/list/pending-address';

/** Forgets a noted move once it is no longer under way, or its control has gone */
export function useMoveEnd(moving: boolean) {
  const move = useRef<Move | null>(null);
  useEffect(() => {
    if (moving) return;
    endMove(move.current);
    move.current = null;
  }, [moving]);
  useEffect(() => () => endMove(move.current), []);
  return move;
}

/** Moves a list to `href`, which changes the parameters `own`; a move still under way keeps its own changes. */
export function useListMove() {
  const router = useRouter();
  const [moving, start] = useTransition();
  const current = useMoveEnd(moving);
  const move = useCallback(
    (href: string, own: readonly string[], scroll?: boolean) => {
      const to = onTopOfMove(href, own);
      current.current = noteMove(to);
      start(() => router.push(to, { scroll }));
      return to;
    },
    [router, current],
  );
  return { move, moving };
}
