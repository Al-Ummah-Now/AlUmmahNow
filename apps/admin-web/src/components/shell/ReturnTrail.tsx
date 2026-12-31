'use client';

import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { forgetMove } from '@/lib/list/pending-address';
import { rememberAddress } from '@/lib/list/return-trail';

/** Remembers every address the admin shows in this browser tab, for the links back to it, and ends the move that led there. */
export function ReturnTrail() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  useEffect(() => {
    rememberAddress(search ? `${pathname}?${search}` : pathname);
    // The page is there: the next change starts from its address
    forgetMove();
  }, [pathname, search]);
  return null;
}
