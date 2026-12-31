'use client';

import Link from '@/components/AppLink';
import { NavProgress } from '@/components/NavProgress';
import { useListMove } from './useListMove';

/**
 * A link that changes the parameters `own` of the list it stands on (its order, page or tab). Pressed while an earlier
 * change is still under way, it adds to that one (lib/list/pending-address.ts).
 */
export function ListLink({ href, own, scroll, ...props }: Omit<Parameters<typeof Link>[0], 'href' | 'onNavigate'> & { href: string; own: readonly string[] }) {
  const { move, moving } = useListMove();
  return (
    <>
      <Link
        {...props}
        href={href}
        scroll={scroll}
        onNavigate={(event) => {
          event.preventDefault();
          move(href, own, scroll);
        }}
      />
      {moving && <NavProgress />}
    </>
  );
}
