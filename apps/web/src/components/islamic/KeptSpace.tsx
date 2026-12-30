'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { useBrowserLayoutEffect } from '@/hooks/useSteady';
import { leaveSpace, rememberSpace, restoreSpace, type KeptPlace } from '@/lib/home/kept-space';
import '@/theme/islamic.css';

interface KeptSpaceProps {
  place: KeptPlace;
  /** Its content is drawn */
  shows: boolean;
  /** There will be none (a failed answer says the same): no place next time */
  none: boolean;
  children: ReactNode;
}

/** The place of a part of Home that comes late, as tall as it was last time (lib/home/kept-space.ts) */
export function KeptSpace({ place, shows, none, children }: KeptSpaceProps) {
  const slot = useRef<HTMLDivElement>(null);
  useBrowserLayoutEffect(() => {
    restoreSpace(place);
    return () => leaveSpace(place);
  }, [place]);
  useEffect(() => {
    if (none) rememberSpace(place, null);
  }, [none, place]);
  useEffect(() => {
    const element = slot.current;
    if (!shows || !element || typeof ResizeObserver === 'undefined') return;
    // What is in it, not the place kept for it: that may be from a wider screen
    const observer = new ResizeObserver(() => {
      const content = element.firstElementChild;
      if (!content) return;
      const { marginBlockStart, marginBlockEnd } = getComputedStyle(content);
      rememberSpace(place, content.getBoundingClientRect().height + (parseFloat(marginBlockStart) || 0) + (parseFloat(marginBlockEnd) || 0));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [shows, place]);
  return <div ref={slot} className="isl-kept" data-place={place}>{children}</div>;
}
