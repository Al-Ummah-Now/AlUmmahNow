'use client';

import NextLink, { useLinkStatus } from 'next/link';
import { NavProgress } from '@/components/NavProgress';
import { noteMove, type Move } from '@/lib/list/pending-address';
import { useMoveEnd } from '@/components/list/useListMove';
import { useEffect, useRef, useState, type FocusEvent, type MouseEvent, type TouchEvent } from 'react';

// Exactly the props next/link accepts, typed by next's own React types (taken from
// its call signature: ComponentProps resolves to {} where two @types/react meet)
type LinkProps = Parameters<typeof NextLink>[0];

/** Inside a link: the progress bar while that link's page loads */
function LinkProgress({ noted }: { noted: { current: Move | null } }) {
  const { pending } = useLinkStatus();
  const move = useMoveEnd(pending);
  useEffect(() => {
    if (pending) move.current = noted.current;
  }, [pending, move, noted]);
  return pending ? <NavProgress /> : null;
}

/**
 * next/link that prefetches on intent (hover, focus, touch) instead of whenever
 * the link scrolls into view. Viewport prefetch rendered every visible nav link
 * and video card on the server for each page view, about 20 extra Worker
 * requests per page, most of them for pages nobody opened (2026-11-11: ~10x
 * the page views on QA, most of the account's Workers requests and CPU).
 *
 * While its page loads, a link shows the progress bar (NavProgress).
 *
 * A link that passes `prefetch` explicitly keeps exactly that behaviour.
 * Import this instead of `next/link` (lint enforces it). React 19: `ref` is a plain prop.
 */
export default function Link({ prefetch, onMouseEnter, onFocus, onTouchStart, onNavigate, ref, children, ...props }: LinkProps) {
  const [intent, setIntent] = useState(false);
  const noted = useRef<Move | null>(null);
  return (
    <NextLink
      ref={ref}
      {...props}
      // false: no prefetch at all; null ("auto"): Next's default prefetch, which
      // starts as soon as this link instance mounts with prefetch on
      prefetch={prefetch !== undefined ? prefetch : intent ? null : false}
      // A list's next change starts from here, also before this page is there
      onNavigate={(event) => {
        let stopped = false;
        onNavigate?.({ preventDefault: () => { stopped = true; event.preventDefault(); } });
        if (!stopped) noted.current = noteMove(typeof props.href === 'string' ? props.href : '');
      }}
      onMouseEnter={(e: MouseEvent<HTMLAnchorElement>) => {
        setIntent(true);
        onMouseEnter?.(e);
      }}
      onFocus={(e: FocusEvent<HTMLAnchorElement>) => {
        setIntent(true);
        onFocus?.(e);
      }}
      onTouchStart={(e: TouchEvent<HTMLAnchorElement>) => {
        setIntent(true);
        onTouchStart?.(e);
      }}
    >
      {children}
      <LinkProgress noted={noted} />
    </NextLink>
  );
}
