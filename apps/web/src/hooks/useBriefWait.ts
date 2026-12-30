'use client';

import { useEffect, useState } from 'react';

/** `waiting`, but never for longer than `ms`: so parts of a page can come together without one slow answer holding the rest */
export function useBriefWait(waiting: boolean, ms = 1000): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!waiting) {
      setOver(false);
      return;
    }
    const timer = setTimeout(() => setOver(true), ms);
    return () => clearTimeout(timer);
  }, [waiting, ms]);
  return waiting && !over;
}
