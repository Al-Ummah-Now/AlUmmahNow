import { logger } from '@/lib/logger-client';
/**
 * Dynamic Locale Layout
 *
 * Root layout for all locale routes (e.g., /en/*, /ar/*, /ur/*, /fr/*).
 *
 * Features:
 * - Locale validation (404 if unsupported)
 * - Text direction (RTL/LTR) based on locale
 * - ProfileGuard integration for user profile management
 * - HTML lang and dir attributes
 */

import React from 'react';
import type { Metadata } from 'next';
import { notFoundMetadata } from '@/lib/seo/not-found-metadata';
import { pageText } from '@/lib/brand';
import { notFound } from 'next/navigation';
import ProfileGuard from '@/components/ProfileGuard';
import { HtmlLocaleAttributes } from '@/components/HtmlLocaleAttributes';
import { NavigationRecorder } from '@/components/analytics/NavigationRecorder';
import { ListenAudioProvider } from '@/components/listen/ListenAudioProvider';
import { isLocaleSupported, getTextDirection } from '@/lib/i18n/utils';
import UndoToastHost from '@/components/common/UndoToastHost';

interface LocaleLayoutProps {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}

/**
 * The site name in the page's language: the title of every page that does not set its own
 * (home included), so /ar pages never carry the English name.
 */
export async function generateMetadata({ params }: Pick<LocaleLayoutProps, 'params'>): Promise<Metadata> {
  const { locale } = await params;
  // The layout answers 404 for it: the error page's title and robots
  if (!isLocaleSupported(locale)) return notFoundMetadata();
  // common.appName, without loading every text of both languages on the server for it (docs/release-pipeline/WORKER-SIZE.md)
  const appName = pageText('{brand}', locale === 'ar' ? 'ar' : 'en');
  // "{page} | site" on every page that sets its own title; the site name alone otherwise (wiki AUN-SEO)
  return { title: { default: appName, template: `%s | ${appName}` } };
}

/**
 * Root layout for dynamic locale routes
 *
 * Validates the locale and sets up the appropriate text direction.
 * Falls back to 404 if the locale is not supported.
 */
export default async function LocaleLayout({
  children,
  params,
}: LocaleLayoutProps) {
  const { locale } = await params;

  // Validate locale - return 404 if not supported
  if (!isLocaleSupported(locale)) {
    logger.debug(`[LocaleLayout] Unsupported locale requested: ${locale}`);
    notFound();
  }

  // Get text direction for the locale
  const dir = getTextDirection(locale);

  // Log locale activation (development only)
  if (process.env.NODE_ENV === 'development') {
    logger.debug(`[LocaleLayout] Activating locale: ${locale} (${dir})`);
  }

  return (
    <ProfileGuard>
      <HtmlLocaleAttributes locale={locale} dir={dir} />
      <NavigationRecorder />
      <ListenAudioProvider>
        <div dir={dir} lang={locale}>
          {children}
          <UndoToastHost />
        </div>
      </ListenAudioProvider>
    </ProfileGuard>
  );
}
