'use client';

import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';

/**
 * Brings the setting a related-settings link points at into view and highlights it for a moment
 * (components/costs/related.tsx). Reads ?focus= first, which survives the sign-in redirect, then
 * the hash. The element may render after hydration (client sections, data loads), so it looks again
 * for a few seconds before giving up.
 */
export const FOCUS_MS = 2600;
const LOOK_FOR_MS = 4000;

export function FocusTarget() {
  const pathname = usePathname();
  const search = useSearchParams();
  const focus = search.get('focus');
  useEffect(() => {
    const id = focus || decodeURIComponent(window.location.hash.slice(1));
    if (!id) return;
    let done = false;
    let clear: number | undefined;
    const started = Date.now();
    const tryFocus = () => {
      const el = document.getElementById(id);
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.setAttribute('data-focused', 'true');
      const before = { outline: el.style.outline, offset: el.style.outlineOffset, radius: el.style.borderRadius };
      el.style.outline = '2px solid var(--accent)';
      el.style.outlineOffset = '4px';
      if (!before.radius) el.style.borderRadius = '0.5rem';
      clear = window.setTimeout(() => {
        el.removeAttribute('data-focused');
        el.style.outline = before.outline;
        el.style.outlineOffset = before.offset;
        el.style.borderRadius = before.radius;
      }, FOCUS_MS);
      return true;
    };
    if (tryFocus()) return () => window.clearTimeout(clear);
    const timer = window.setInterval(() => {
      if (done) return;
      if (tryFocus() || Date.now() - started > LOOK_FOR_MS) {
        done = true;
        window.clearInterval(timer);
      }
    }, 150);
    return () => {
      done = true;
      window.clearInterval(timer);
      window.clearTimeout(clear);
    };
  }, [pathname, focus]);
  return null;
}
