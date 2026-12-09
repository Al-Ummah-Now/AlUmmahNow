'use client';

import React from 'react';
import { usePathname } from 'next/navigation';
import { useLanguage } from '@/hooks/useLanguage';
import { loginRoutePath } from '@/lib/auth/silent-sign-in';

export interface LibrarySignInLinkProps {
  /** Canonical fallback path when usePathname() is empty or root (e.g. unit tests). */
  fallbackPath: string;
  /** Optional query string (including leading '?') to preserve across sign-in. */
  search?: string;
}

/**
 * Primary sign-in action for signed-out Library and History pages (#721):
 * returns to the current page through `/api/auth/login` in the active locale.
 */
export function LibrarySignInLink({ fallbackPath, search = '' }: LibrarySignInLinkProps) {
  const { t, lang } = useLanguage();
  const pathname = usePathname();
  const basePath = pathname && pathname !== '/' ? pathname : fallbackPath;
  const href = loginRoutePath(`${basePath}${search}`, lang);

  return (
    <a
      href={href}
      data-testid="library-sign-in"
      className="mt-6 inline-flex min-h-10 items-center justify-center rounded-full bg-[var(--fanous-color-primary)] px-6 py-2 text-sm font-semibold text-[var(--fanous-color-on-primary)] transition-colors hover:bg-[var(--fanous-color-primary-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fanous-color-focus-ring)]"
    >
      {t.library.signIn}
    </a>
  );
}
