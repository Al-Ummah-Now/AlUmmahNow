'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { DiscoveryAdminState } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { getDiscoveryState } from '@/lib/api/discovery';
import Link from '@/components/AppLink';
import { PinForm } from './PinForm';
import { smallButton } from './pin-ui';

export function VideoPinAction({ video }: { video: { id: string; name: string } }) {
  const { t } = useLanguage();
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DiscoveryAdminState | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    ref.current?.showModal();
    getDiscoveryState().then(result => {
      if (active) setState(result);
    }).catch(() => { if (active) setError(t('discovery.unified.loadFailed')); });
    return () => { active = false; };
  }, [open, t]);
  return <>
    <button type="button" className={smallButton} aria-label={t('discovery.unified.actionNamed', { name: video.name })} onClick={() => {
      setState(null); setError(''); setNotice(''); setOpen(true);
    }}>{t('discovery.unified.action')}</button>
    {open && <dialog data-help-exempt="modal containing the pin editor" ref={ref} aria-labelledby={id} className="m-auto max-h-[90dvh] w-[min(36rem,calc(100vw-2rem))] overflow-auto rounded-lg border border-border bg-surface p-5 text-start text-fg" onClose={() => setOpen(false)}>
      <h2 id={id} className="text-xl font-semibold">{t('discovery.unified.dialogTitle', { name: video.name })}</h2>
      <div className="my-4 flex flex-wrap gap-2">
        <button className={smallButton} type="button" onClick={() => ref.current?.close()}>{t('discovery.unified.close')}</button>
        <Link className={smallButton} href="/discovery">{t('discovery.unified.openList')}</Link>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice ? <p role="status">{notice}</p> : state?.canManage ? <PinForm title={false} categories={state.categories} video={video} onError={setError} onPinned={(_, place) => setNotice(t('discovery.unified.added', { place }))} /> :
        <p>{state ? t('discovery.readOnly') : !error && t('discovery.unified.loading')}</p>}
    </dialog>}
  </>;
}
