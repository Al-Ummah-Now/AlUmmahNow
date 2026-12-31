'use client';

/** A paged list of Shorts that is as it was when Back leaves the player for it (lib/shorts/place.ts). */
import { useLayoutEffect, useState } from 'react';
import type { VideoObject } from '@al-ummah/shared-types';
import type { CursorListState, CursorPage } from '@/hooks/useCursorList';
import { keepPlace, keptPlace } from '@/lib/shorts/place';

interface KeptList {
  page: CursorPage<VideoObject>;
  top: number;
}

export function useKeptList(name: string, initialPage?: CursorPage<VideoObject>) {
  const [kept] = useState(() => keptPlace<KeptList>(name));
  useLayoutEffect(() => {
    if (kept) window.scrollTo({ top: kept.top, behavior: 'instant' });
  }, [kept]);
  return {
    initialPage: kept?.page ?? initialPage,
    /** For the list's element: a card in it was pressed */
    onClickCapture: (list: CursorListState<VideoObject>) => () => {
      if (list.items.length) keepPlace(name, { page: { data: list.items, cursor: list.cursor }, top: window.scrollY } satisfies KeptList);
    },
  };
}
