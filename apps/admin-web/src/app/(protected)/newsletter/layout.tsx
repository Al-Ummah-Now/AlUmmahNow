import { PageTabs } from '@/components/PageTabs';
import { ErrorAlert } from '@/components/ui';
import { getAdminSession } from '@/lib/auth';
import { canManageNewsletter } from '@/lib/roles';
import { getI18n } from '@/i18n/server';

/**
 * Newsletter (AlUmmahNowUI#6): Issues and Subscribers, each its own route under one title and tab bar (owner,
 * 2026-11-30). error.tsx keeps them when a tab fails.
 */
export default async function NewsletterLayout({ children }: { children: React.ReactNode }) {
  const { t } = await getI18n();
  const session = await getAdminSession();
  if (!canManageNewsletter(session?.user.role)) return <ErrorAlert testId="newsletter-no-access">{t('newsletter.noAccess')}</ErrorAlert>;
  return (
    <div>
      <div className="mb-4 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('newsletter.title')}</h1>
        <p className="text-fg-muted mt-1">{t('newsletter.subtitle')}</p>
      </div>
      <PageTabs area="/newsletter" label="subPages.newsletter.label" />
      {children}
    </div>
  );
}
