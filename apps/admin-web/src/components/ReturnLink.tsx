'use client';

import type { ComponentProps } from 'react';
import Link from '@/components/AppLink';
import { useReturnTo } from '@/hooks/useReturnTo';
import type { ReturnRule } from '@/lib/list/return-trail';

/** A link back to `list` as the admin left it: its tab, filters, sort and page (lib/list/return-trail.ts). */
export function ReturnLink({ list, without, defaults, ...props }: Omit<ComponentProps<typeof Link>, 'href'> & { list: string } & ReturnRule) {
  const returnTo = useReturnTo();
  return <Link {...props} href={returnTo(list, { without, defaults })} />;
}
