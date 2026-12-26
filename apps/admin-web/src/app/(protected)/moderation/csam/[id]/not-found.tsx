import { getI18n } from '@/i18n/server';
import { cardClass, linkClass } from '@/components/ui';
import { ReturnLink } from '@/components/ReturnLink';

export default async function CsamCaseNotFound() {
  const { t } = await getI18n();
  return (
    <div data-help-exempt="a not-found page: its text says what happened" className={`${cardClass} text-center`} data-testid="csam-case-not-found">
      <h1 className="text-2xl font-bold text-fg mb-2">{t('csamPage.notFound')}</h1>
      <ReturnLink list="/moderation/csam" className={linkClass}>{t('csamPage.back')}</ReturnLink>
    </div>
  );
}
