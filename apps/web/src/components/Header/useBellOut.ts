'use client';

import { useEffect, useState } from 'react';

/** Whether larger text has the bell in the menu (aun-nav.css "larger text": below 12.5rem). */
export function useBellOut() {
  const [out, setOut] = useState(false);
  useEffect(() => {
    const inBar = window.matchMedia('(min-width: 12.5rem)');
    const sync = () => setOut(!inBar.matches);
    sync();
    inBar.addEventListener('change', sync);
    return () => inBar.removeEventListener('change', sync);
  }, []);
  return out;
}
