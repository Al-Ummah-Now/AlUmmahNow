'use client';

import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react';
import { getDirection, type Locale, type Theme } from './config';
import { createTranslator, type Messages, type Translator, type TranslatorDefaults } from './translate';

interface I18nContextValue {
  locale: Locale;
  /** The saved light/dark choice; null follows the device. */
  theme: Theme | null;
  dir: 'ltr' | 'rtl';
  isRTL: boolean;
  t: Translator;
  /** What I18nDefaults set, for a translator made below it */
  defaults?: TranslatorDefaults;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  locale,
  theme,
  children,
}: {
  locale: Locale;
  theme: Theme | null;
  children: React.ReactNode;
}): React.ReactElement {
  const value = useMemo<I18nContextValue>(() => {
    const dir = getDirection(locale);
    return { locale, theme, dir, isRTL: dir === 'rtl', t: createTranslator(locale) };
  }, [locale, theme]);

  // createElement rather than JSX: with the hoisted node_modules layout the
  // global JSX namespace comes from the root @types/react@18 (via Next), which
  // rejects a Provider typed by admin-web's own @types/react@19.
  return createElement(I18nContext.Provider, { value }, children as ReactNode) as unknown as React.ReactElement;
}

/**
 * The admin's retention values for every string below it (`{restoreDays}`, `{errorDays}`; #1432).
 * Set by the protected layout from admin-api; outside it the code defaults apply.
 */
export function I18nDefaults({ defaults, children }: { defaults: TranslatorDefaults; children: React.ReactNode }): React.ReactElement {
  const parent = useLanguage();
  const value = useMemo<I18nContextValue>(
    () => ({ ...parent, defaults, t: createTranslator(parent.locale, defaults) }),
    [parent, defaults],
  );
  return createElement(I18nContext.Provider, { value }, children as ReactNode) as unknown as React.ReactElement;
}

/** Adds a page's own texts to the strings below it. Pages use <PageTexts> (PageTexts.tsx), which takes them from the server. */
export function OwnTexts({ texts, children }: { texts: Partial<Messages>; children: React.ReactNode }): React.ReactElement {
  const parent = useLanguage();
  const value = useMemo<I18nContextValue>(
    () => ({ ...parent, t: createTranslator(parent.locale, parent.defaults, texts) }),
    [parent, texts],
  );
  return createElement(I18nContext.Provider, { value }, children as ReactNode) as unknown as React.ReactElement;
}

/** Client-side access to the active locale, direction and translator. */
export function useLanguage(): I18nContextValue {
  const value = useContext(I18nContext);
  if (!value) {
    throw new Error('useLanguage must be used inside <I18nProvider>');
  }
  return value;
}

/** The active locale, or null outside <I18nProvider> (components that also take the locale as a prop). */
export function useOptionalLocale(): Locale | null {
  return useContext(I18nContext)?.locale ?? null;
}
