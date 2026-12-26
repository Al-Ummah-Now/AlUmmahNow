'use client';

import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { rememberAddress } from '@/lib/list/return-trail';

/** Remembers every address the admin shows in this browser tab, for the links back to it. */
export function ReturnTrail() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  useEffect(() => rememberAddress(search ? `${pathname}?${search}` : pathname), [pathname, search]);
  return null;
}
