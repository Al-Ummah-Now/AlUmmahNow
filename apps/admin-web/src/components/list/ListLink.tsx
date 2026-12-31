'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/AppLink';
import { NavProgress } from '@/components/NavProgress';
import { noteMove, onTopOfMove } from '@/lib/list/pending-address';

/**
 * A link that changes the parameters `own` of the list it stands on (its order, page or tab). Pressed while an earlier
 * change is still under way, it adds to that one (lib/list/pending-address.ts).
 */
export function ListLink({ href, own, scroll, ...props }: Omit<Parameters<typeof Link>[0], 'href' | 'onNavigate'> & { href: string; own: readonly string[] }) {
  const router = useRouter();
  const [moving, start] = useTransition();
  return (
    <>
      <Link
        {...props}
        href={href}
        scroll={scroll}
        onNavigate={(event) => {
          const to = onTopOfMove(href, own);
          if (to === href) return;
          event.preventDefault();
          noteMove(to);
          start(() => router.push(to, { scroll }));
        }}
      />
      {moving && <NavProgress />}
    </>
  );
}
