'use client';

/**
 * Takes the admin to the section or setting the address names (`?focus=<anchor>` or `#<anchor>`): scrolls to it,
 * focuses it and briefly highlights it (./jump). Mounted once inside AdminShell, so every protected admin page gets it.
 */
import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { readFocusAnchor } from './anchor';
import { jumpToSetting, onJumpAgain } from './jump';

export function SettingAnchorFocus() {
  const pathname = usePathname();
  const searchString = useSearchParams().toString();

  useEffect(() => {
    let cancel: (() => void) | null = null;
    let frame = 0;
    const trigger = () => {
      cancel?.();
      window.cancelAnimationFrame(frame);
      const anchor = readFocusAnchor(window.location.search, window.location.hash);
      // A frame later: after the page's own effects and the router's scroll
      if (anchor) frame = window.requestAnimationFrame(() => (cancel = jumpToSetting(anchor)));
    };
    trigger();
    window.addEventListener('hashchange', trigger);
    const off = onJumpAgain(trigger);
    return () => {
      window.removeEventListener('hashchange', trigger);
      off();
      window.cancelAnimationFrame(frame);
      cancel?.();
    };
  }, [pathname, searchString]);

  return null;
}
