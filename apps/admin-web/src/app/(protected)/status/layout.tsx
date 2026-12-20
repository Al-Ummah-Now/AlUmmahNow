import type { ReactNode } from 'react';
import { AreaLayout } from '@/components/AreaLayout';
import { linkClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { publicStatusUrl } from './model';

export const dynamic = 'force-dynamic';

/**
 * Status (docs/status-page/README.md), split into tabs (owner 2026-12-20: a Save is the end of its page): the
 * incidents and scheduled maintenance admins post on the public status page (en + ar), what its checks see now, and
 * who is told. Admins and super admins.
 */
export default async function StatusLayout({ children }: { children: ReactNode }) {
  const { t } = await getI18n();
  return (
    <AreaLayout
      area="/status"
      title="statusPage.title"
      subtitle="statusPage.subtitle"
      noAccess="statusPage.noAccess"
      noAccessTestId="status-no-access"
      tabsLabel="subPages.status.label"
      aside={<a className={linkClass} href={publicStatusUrl()} target="_blank" rel="noopener noreferrer" data-testid="status-public-link">{t('statusPage.openPublic')}</a>}
    >
      {children}
    </AreaLayout>
  );
}
