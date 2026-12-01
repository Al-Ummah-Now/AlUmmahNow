'use client';

import { useEffect, useState } from 'react';
import type { ThumbnailChoicesStatus } from '@al-ummah/shared-types';
import { useConfirm } from '@/components/content/actions';
import { smallButtonClass } from '@/components/content/parts';
import { useLanguage } from '@/i18n/I18nProvider';
import { generateThumbnailChoices, getThumbnailChoicesStatus } from '@/lib/api/admin';

export function ThumbnailChoicesAction({ videoId }: { videoId?: string }) {
  const { t } = useLanguage();
  const { confirm, dialog } = useConfirm();
  const [state, setState] = useState<ThumbnailChoicesStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const status = state?.status;

  useEffect(() => {
    if (!videoId || (status && status !== 'queued')) return;
    let live = true;
    const refresh = async () => {
      const result = await getThumbnailChoicesStatus(videoId).catch(() => null);
      if (live && result) setState(result);
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [status, videoId]);

  if (videoId && (!state || status === 'ineligible')) return null;

  const label = videoId
    ? t(status === 'failed' ? 'thumbnailChoices.retry' : 'thumbnailChoices.generate')
    : t('thumbnailChoices.generateAll');

  async function queue() {
    if (!videoId && !(await confirm({ title: label, body: t('thumbnailChoices.confirmAll'), confirmLabel: label, testId: 'thumbnail-choices-confirm-all' }))) return;
    setBusy(true);
    setError(false);
    const result = await generateThumbnailChoices(videoId).catch(() => null);
    setBusy(false);
    if (result?.ok) setState(result.data);
    else setError(true);
  }

  return (
    <div className="my-2 flex flex-wrap items-center gap-2">
      {(!videoId || (status !== 'ready' && status !== 'queued')) && (
        <button className={smallButtonClass} type="button" disabled={busy} onClick={() => void queue()}
          data-testid={videoId ? 'video-thumbnail-choices-generate' : 'video-thumbnail-choices-generate-all'}>
          {busy ? t('content.working') : label}
        </button>
      )}
      {status === 'queued' && <span role="status" className="text-sm">{t('thumbnailChoices.queued')}</span>}
      {status === 'ready' && <span role="status" className="text-sm">{t('thumbnailChoices.ready')}</span>}
      {status === 'failed' && (
        <span role="alert" className="text-sm text-danger-fg">
          {t('thumbnailChoices.failed')}{state?.error && <span className="ms-2" dir="auto">{state.error}</span>}
        </span>
      )}
      {error && <span role="alert" className="text-sm text-danger-fg">{t('processing.failed')}</span>}
      {dialog}
    </div>
  );
}
