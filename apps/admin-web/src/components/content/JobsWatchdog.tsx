'use client';

/**
 * Operations › Jobs, super admins: the stalled-job check (#2458 review S3; api-videos sweepStalledJobs). Every 10
 * minutes it sends an unfinished job whose row stopped moving once more, and stops it as failed (with its Errors
 * page item and Retry) if it still does not move. This shows its last run and runs it now (owner rule: every job
 * has a manual trigger and shows what it did).
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { personView } from '@/components/audit/audit-model';
import { PersonName } from '@/components/audit/Named';
import { useNames } from '@/components/audit/useNames';
import { fillNodes } from '@/components/audit/fill';
import { secondaryButtonClass } from '@/components/ui';
import { formatNumber } from '@/i18n/translate';
import { useLanguage } from '@/i18n/I18nProvider';
import { runJobsWatchdog } from '@/lib/api/content';
import type { WatchdogRun } from '@/lib/api/content-types';
import { logger } from '@/lib/logger-client';

function RunBy({ by }: { by: string }) {
  const { t } = useLanguage();
  const names = useNames(by === 'cron' ? [] : [{ kind: 'user', id: by }]);
  if (by === 'cron') return <>{t('jobs.watchdogByCron')}</>;
  const person = personView(by, names, t);
  if (person.unknown) return <>{t('jobs.watchdogByAdmin')}</>;
  return <>{fillNodes(t('jobs.watchdogByPerson'), { actor: <PersonName person={person} showEmail={false} /> })}</>;
}

export function JobsWatchdog({ initial }: { initial: WatchdogRun | null }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const [last, setLast] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [justRan, setJustRan] = useState(false);
  const statusRef = useRef<HTMLDivElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const [focusTo, setFocusTo] = useState<'status' | 'alert' | null>(null);

  useEffect(() => setLast(initial), [initial]);
  useEffect(() => {
    if (!focusTo) return;
    (focusTo === 'status' ? statusRef : alertRef).current?.focus();
    setFocusTo(null);
  }, [focusTo]);

  async function run() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setJustRan(false);
    const result = await runJobsWatchdog().catch((error: unknown) => {
      logger.error('[jobs] Stalled-job check request failed', { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    setBusy(false);
    if (!result?.ok) {
      logger.warn('[jobs] Stalled-job check refused', { status: result && !result.ok ? result.status : 0 });
      setFailed(true);
      setFocusTo('alert');
      return;
    }
    setLast(result.data.last);
    setJustRan(true);
    setFocusTo('status');
    // Jobs it sent again or stopped show in the list
    if (result.data.last.resent || result.data.last.stopped) router.refresh();
  }

  const n = (value: number) => formatNumber(value, locale);
  return (
    <HelpCard help="operations.stalled-job-check" aria-labelledby="jobs-watchdog-title" className="mt-8 bg-surface border border-border rounded-lg p-4" data-testid="jobs-watchdog">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 id="jobs-watchdog-title" className="text-base font-semibold text-fg">{t('jobs.watchdogTitle')}</h2>
          <p className="mt-1 text-sm text-fg-muted max-w-3xl">{t('jobs.watchdogHint')}</p>
        </div>
        <button
          type="button"
          className={`${secondaryButtonClass} shrink-0 self-start`}
          onClick={() => void run()}
          disabled={busy}
          aria-busy={busy || undefined}
          data-testid="jobs-watchdog-run"
        >
          {busy ? t('jobs.watchdogRunning') : t('jobs.watchdogRun')}
        </button>
      </div>
      <div ref={statusRef} role="status" tabIndex={-1} className="mt-3 text-sm text-fg focus:outline-none" data-testid="jobs-watchdog-status">
        {last ? (
          <p data-testid="jobs-watchdog-last">
            {fillNodes(t('jobs.watchdogLast'), { time: <LocalTime value={last.at} clock withTime /> })}{' '}
            <RunBy by={last.by} />{' '}
            {t('jobs.watchdogCounts', { checked: n(last.checked), resent: n(last.resent), stopped: n(last.stopped) })}
            {last.more && <> {t('jobs.watchdogMore')}</>}
          </p>
        ) : (
          <p className="text-fg-muted" data-testid="jobs-watchdog-never">{t('jobs.watchdogNever')}</p>
        )}
        {justRan && <p className="mt-1 text-fg-muted" data-testid="jobs-watchdog-done">{t('jobs.watchdogDone')}</p>}
      </div>
      <div ref={alertRef} role="alert" tabIndex={-1} className="focus:outline-none" data-testid="jobs-watchdog-alert">
        {failed && <p className="mt-2 text-sm text-danger-fg" data-testid="jobs-watchdog-error">{t('jobs.watchdogFailed')}</p>}
      </div>
    </HelpCard>
  );
}
