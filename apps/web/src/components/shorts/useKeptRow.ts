'use client';

/** A row of Shorts that is as it was when Back leaves the player for it (lib/shorts/place.ts). */
import { useLayoutEffect, type RefObject } from 'react';
import { keepPlace, keptPlace } from '@/lib/shorts/place';

/** `name`: none keeps no place. Returns the row's onClickCapture. */
export function useKeptRow(row: RefObject<HTMLElement | null>, name?: string): (() => void) | undefined {
  useLayoutEffect(() => {
    const place = name ? keptPlace<{ left: number; top: number }>(name) : undefined;
    if (!place) return;
    if (row.current) row.current.scrollLeft = place.left;
    window.scrollTo({ top: place.top, behavior: 'instant' });
  }, [name, row]);
  return name ? () => keepPlace(name, { left: row.current?.scrollLeft ?? 0, top: window.scrollY }) : undefined;
}
