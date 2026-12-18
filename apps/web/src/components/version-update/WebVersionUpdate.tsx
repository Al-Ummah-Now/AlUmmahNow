'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { VersionUpdateBar } from './VersionUpdateBar';
import { versionCopy } from './copy';

export function WebVersionUpdate({ stage }: { stage: boolean }) {
  const { locale } = useLanguage();
  const { confirm, dialog } = useConfirm();
  const copy = versionCopy[locale === 'ar' ? 'ar' : 'en'];
  return <>
    <VersionUpdateBar locale={locale === 'ar' ? 'ar' : 'en'} stage={stage}
      confirmReload={() => confirm({ title: copy.reload, description: copy.discard, confirmLabel: copy.reload })} />
    {dialog}
  </>;
}
