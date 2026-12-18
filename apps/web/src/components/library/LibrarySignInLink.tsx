'use client';

import React from 'react';
import type { LucideIcon } from 'lucide-react';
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

export interface LibrarySignedOutStateProps {
  dir: 'ltr' | 'rtl';
  icon: LucideIcon;
  title: string;
  message: string;
  fallbackPath: string;
  search?: string;
}

/**
 * Shared signed-out state for the "You" section pages (Library, History,
 * Continue watching, Watch later, Liked videos, Saved posts) so icon size,
 * spacing, typography and sign-in action stay identical across all six (#721).
 */
export function LibrarySignedOutState({
  dir,
  icon: Icon,
  title,
  message,
  fallbackPath,
  search = '',
}: LibrarySignedOutStateProps) {
  return (
    <main dir={dir} className="mx-auto max-w-3xl px-4 py-12 text-center" data-testid="library-signed-out">
      <Icon className="mx-auto mb-3 h-10 w-10 text-[var(--fanous-color-text-secondary)]" aria-hidden="true" />
      <h1 className="mb-2 text-2xl font-bold text-[var(--fanous-color-text-primary)]">{title}</h1>
      <p className="text-[var(--fanous-color-text-secondary)]">{message}</p>
      <LibrarySignInLink fallbackPath={fallbackPath} search={search} />
    </main>
  );
}
