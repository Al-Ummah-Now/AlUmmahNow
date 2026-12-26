'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import Link from '@/components/AppLink';
import { linkClass } from '@/components/ui';
import { pageBefore } from '@/lib/list/return-trail';

const noSubscribe = () => () => {};

/**
 * For pages opened from anywhere (the guide): a link back to the page shown before `area`, as it was left. Its line is
 * always there, so nothing moves when the browser fills it in; opened directly there is nothing to go back to.
 */
export function BackToPage({ area, children }: { area: string; children: ReactNode }) {
  const href = useSyncExternalStore(noSubscribe, () => pageBefore(area), () => null);
  return <p className="mb-2 min-h-6 text-sm">{href && <Link href={href} className={linkClass} data-testid="back-to-page">{children}</Link>}</p>;
}
