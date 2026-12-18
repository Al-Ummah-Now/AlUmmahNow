'use client';

import { useLanguage } from '@/i18n/I18nProvider';
import { useConfirm } from '@/components/content/actions';
import { VersionUpdateBar } from '../../../web/src/components/version-update/VersionUpdateBar';
import { versionCopy } from '../../../web/src/components/version-update/copy';

export function AdminVersionUpdate({ stage, showNotes }: { stage: boolean; showNotes: boolean }) {
  const { locale } = useLanguage();
  const { confirm, dialog } = useConfirm();
  const copy = versionCopy[locale];
  return <>
    <VersionUpdateBar locale={locale} stage={stage} admin showNotes={showNotes}
      confirmReload={() => confirm({ title: copy.reload, body: copy.discard, confirmLabel: copy.reload, testId: 'version-reload-confirm' })} />
    {dialog}
  </>;
}
