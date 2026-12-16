'use client';

/**
 * The English / Arabic switch of a form that edits text in both languages (profile create and
 * edit, Studio's channel profile). The site's tab row (`.tab-item`, globals.css): every tab keeps
 * one shape, and the selected one shows only by its underline, tint and text colour, never as a
 * pill of its own (owner, 2026-12-16: "selected tab (lang) becomes pill shaped").
 *
 * A radio group: it picks which language the fields edit, it does not swap panels. Language names
 * are autonyms (each in its own script), as on the upload page.
 */
import { cn } from '@/lib/utils';

export type EditLanguage = 'en' | 'ar';

const AUTONYMS: Record<EditLanguage, string> = { en: 'English', ar: 'العربية' };

export function LanguageTabs({
  value,
  onChange,
  label,
  testIdPrefix,
  className,
}: {
  value: EditLanguage;
  onChange: (lang: EditLanguage) => void;
  /** The group's accessible name, e.g. "Editing language" */
  label: string;
  /** Each tab's test id is `${testIdPrefix}-en` / `${testIdPrefix}-ar` */
  testIdPrefix: string;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={cn('inline-flex border-b border-border', className)}>
      {(['en', 'ar'] as const).map((lang) => (
        <button
          key={lang}
          type="button"
          role="radio"
          aria-checked={value === lang}
          data-active={value === lang}
          onClick={() => onChange(lang)}
          lang={lang}
          className="tab-item"
          data-testid={`${testIdPrefix}-${lang}`}
        >
          {AUTONYMS[lang]}
        </button>
      ))}
    </div>
  );
}
