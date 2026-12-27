'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Mp4MissingFailure, Mp4MissingRun } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { getMp4Missing, startMp4Missing } from '@/lib/api/admin';
import { useLanguage } from '@/i18n/I18nProvider';
import { SectionLoadError } from '@/components/SectionLoadError';
import { cardClass, linkClass } from '@/components/ui';
import { ConfirmButton } from '@/components/content/actions';
import { LocalTime } from '@/components/LocalTime';
import type { Translator } from '@/i18n/translate';
import { logger } from '@/lib/logger-client';
import { deliveryFormats } from './format';
import { HelpCard } from '@/components/help/HelpCard';
import { mp4MissingActive, mp4MissingErrorsHref } from './mp4-missing-view';

const REFRESH_MS = 10_000;

/**
 * "Make missing MP4s (most viewed first)" (api-videos lib/media/mp4-missing.ts): one button for super
 * admins, then the run's progress (queued, done, failed, waiting) and its failures, each linked to its
 * Errors page item, where Retry makes the MP4 again.
 */
export function Mp4Missing({ initial, failed }: { initial: Mp4MissingRun | null; failed: boolean }) {
  const { t, locale } = useLanguage();
  const f = deliveryFormats(locale);
  const [run, setRun] = useState(initial);
  const [error, setError] = useState<string | null>(failed ? t('mp4Missing.loadFailed') : null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const result = await getMp4Missing();
      if (result.ok) {
        setRun(result.data);
        setError(null);
      } else setError(t('mp4Missing.loadFailed'));
    } catch (e) {
      logger.warn('[media] Missing MP4s request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('mp4Missing.loadFailed'));
    } finally {
      inFlight.current = false;
    }
  }, [t]);

  // While pages run or jobs are still out, the figures move: read them again every few seconds
  const active = mp4MissingActive(run);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [active, refresh]);

  async function start() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await startMp4Missing();
      if (!result.ok) {
        logger.warn('[media] Missing MP4s start failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('mp4Missing.startFailed'));
        return;
      }
      if (!result.data.started) setNotice(t('mp4Missing.alreadyRunning'));
      await refresh();
    } catch (e) {
      logger.error('[media] Missing MP4s start request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('mp4Missing.startFailed'));
    } finally {
      setBusy(false);
    }
  }

  const running = run?.status === 'running';
  const outcomes = run?.outcomes;
  const figures: { key: string; label: string; value: number | undefined }[] = run
    ? [
        { key: 'scanned', label: t('mp4Missing.scanned'), value: run.counts.scanned },
        { key: 'queued', label: t('mp4Missing.queued'), value: run.counts.queued },
        { key: 'done', label: t('mp4Missing.done'), value: outcomes?.done },
        { key: 'failed', label: t('mp4Missing.failed'), value: outcomes?.failed },
        { key: 'pending', label: t('mp4Missing.pending'), value: outcomes?.pending },
      ]
    : [];

  return (
    <HelpCard help="media.mp4-missing" className={`${cardClass} mb-6 space-y-4`} aria-labelledby="mp4-missing-title" data-testid="mp4-missing">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="mp4-missing-title" className="text-lg font-semibold text-fg">{t('mp4Missing.title')}</h2>
          <p className="text-fg-muted text-sm mt-1">{t('mp4Missing.intro')}</p>
        </div>
        <ConfirmButton
          label={running ? t('mp4Missing.running') : t('mp4Missing.start')}
          title={t('mp4Missing.confirmTitle')}
          body={t('mp4Missing.confirmBody')}
          confirmLabel={t('mp4Missing.confirm')}
          primary
          disabled={busy || running}
          busy={busy}
          testId="mp4-missing-start"
          dialogTestId="mp4-missing-confirm"
          onConfirm={start}
        />
      </div>
      {error && <SectionLoadError testId="mp4-missing-error" message={error} retry={t('common.retry')} retryAction={refresh} />}
      <p role="status" className="text-sm text-fg empty:hidden" data-testid="mp4-missing-notice">{notice}</p>
      {!run && !error && <p className="text-sm text-fg-muted" data-testid="mp4-missing-never">{t('mp4Missing.never')}</p>}
      {run && (
        <>
          <p className="flex flex-wrap gap-1 text-sm text-fg-muted" data-testid="mp4-missing-when">
            <span>{run.finishedAt ? t('mp4Missing.finished') : t('mp4Missing.started')}</span>
            <LocalTime value={run.finishedAt ?? run.startedAt} withTime />
          </p>
          <dl className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5" data-testid="mp4-missing-counts">
            {figures.map((fig) => (
              <div key={fig.key} className="rounded border border-border bg-surface-2 p-3" data-help-exempt="a figure inside its card: the card's ! explains them">
                <dt className="text-sm text-fg-muted">{fig.label}</dt>
                <dd className="mt-1 text-xl font-semibold text-fg tabular-nums" data-testid={`mp4-missing-${fig.key}`}>{f.integer(fig.value ?? 0)}</dd>
              </div>
            ))}
          </dl>
          <p className="text-sm text-fg-muted" data-testid="mp4-missing-skipped">
            {t('mp4Missing.skipped', { hasMp4: f.integer(run.counts.hasMp4), already: f.integer(run.counts.alreadyQueued), skipped: f.integer(run.counts.skipped) })}
          </p>
          {(outcomes?.failed ?? 0) > 0 && (
            <section aria-labelledby="mp4-missing-failures" className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 id="mp4-missing-failures" className="text-base font-semibold text-fg">{t('mp4Missing.failuresTitle', { count: f.integer(outcomes!.failed) })}</h3>
                <Link href={mp4MissingErrorsHref()} className={`${linkClass} text-sm`} data-testid="mp4-missing-all-errors">{t('mp4Missing.allErrors')}</Link>
              </div>
              <p className="text-sm text-fg-muted">{t('mp4Missing.failuresHint')}</p>
              <ul className="divide-y divide-border rounded-lg border border-border" data-testid="mp4-missing-failures-list">
                {(run.failures ?? []).map((item) => <FailureRow key={item.videoId} item={item} t={t} />)}
              </ul>
            </section>
          )}
        </>
      )}
    </HelpCard>
  );
}

function FailureRow({ item, t }: { item: Mp4MissingFailure; t: Translator }) {
  const name = item.title || item.videoId;
  return (
    <li className="flex flex-wrap items-center gap-3 px-3 py-3" data-video-id={item.videoId} data-error-status={item.errorStatus ?? 'pending'}>
      <Link href={`/videos/${encodeURIComponent(item.videoId)}`} className={`own-dir ${linkClass} min-w-0 flex-1 break-words text-sm`} dir="auto">{name}</Link>
      <span className="text-sm text-fg-muted"><LocalTime value={item.at} withTime /></span>
      {item.errorGroupId ? (
        <Link href={`/errors/${encodeURIComponent(item.errorGroupId)}`} className={`${linkClass} text-sm`} data-testid="mp4-missing-open-error">
          {item.errorStatus === 'resolved' || item.errorStatus === 'dismissed' ? t('mp4Missing.errorResolved') : t('mp4Missing.openError')}
        </Link>
      ) : (
        <span className="text-sm text-fg-muted">{t('mp4Missing.errorPending')}</span>
      )}
    </li>
  );
}
