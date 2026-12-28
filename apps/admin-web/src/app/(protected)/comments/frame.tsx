import type { ReactNode } from 'react';
import { PageTabs } from '@/components/PageTabs';
import { PageHeader } from '@/components/content/parts';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';

/** The header and tab bar shared by the comments list and its settings. */
export function CommentsFrame({ t, locale, total, children }: { t: Translator; locale: Locale; total?: number; children: ReactNode }) {
  return (
    <div>
      <div className="[&>div]:mb-4">
        <PageHeader locale={locale} deletedKind="comment" title={t('comments.title')} subtitle={t('comments.subtitle')} total={total} t={t} />
      </div>
      <PageTabs area="/comments" label="subPages.comments.label" />
      {children}
    </div>
  );
}
