/** The breadcrumb on the guide's own pages: starts at the guide's home (HelpCrumbs). */
import { getI18n } from '@/i18n/server';
import { HelpCrumbs } from './HelpCrumbs';

export async function HelpBreadcrumbs({ trail, current }: { trail: { href: string; label: string }[]; current: string }) {
  const { t } = await getI18n();
  return <HelpCrumbs className="mb-3" label={t('nav.breadcrumbs')} trail={[{ href: '/help', label: t('adminHelp.title') }, ...trail]} current={current} />;
}
