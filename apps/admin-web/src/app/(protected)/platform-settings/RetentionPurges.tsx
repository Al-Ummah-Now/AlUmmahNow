'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { RETENTION_PURGES, type RetentionPurge, type RetentionPurgeRun, type RetentionPurgesView } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import { useLanguage } from '@/i18n/I18nProvider';
import Link from '@/components/AppLink';
import { Chip } from '@/components/content/parts';
import { ConfirmDialog } from '@/components/content/actions';
import { secondaryButtonClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { HelpTip } from '@/components/help/HelpTip';
import { LocalTime } from '@/components/LocalTime';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import {
  anyOpen,
  isOpen,
  progressOf,
  PURGE_JOB_HREF,
  PURGE_POLL_MS,
  PURGE_SCHEDULE,
  PURGE_TITLE,
  REASON_LABEL,
  failureOf,
  isNavigation,
  STATUS_LABEL,
  STATUS_TONE,
  STEP_LABEL,
  stepResults,
  waitingJobId,
  withRun,
} from './retention-purge-model';

/**
 * Platform settings → Retention → Purge now (shared-types retention-purge.ts, admin-api lib/retention-purge.ts):
 * the latest run of each scheduled purge, whoever started it, and a super admin's "Purge now". While a run is
 * open the card reads it again every PURGE_POLL_MS: queued → running step N of M → done, or failed with the
 * reason, without a reload. A second press while a run is open shows that run instead of starting another.
 */
export function RetentionPurges({
  initial,
  canRun: mayRun,
  read,
  start,
}: {
  initial: RetentionPurgesView | null;
  /** Super admins (ops:manage), from the session: the button shows even when the first read failed */
  canRun: boolean;
  read: () => Promise<ActionResult<RetentionPurgesView>>;
  start: (purge: RetentionPurge) => Promise<ActionResult<{ run: RetentionPurgeRun; existing: boolean }>>;
}) {
  const { t } = useLanguage();
  const ids = useId();
  const [view, setView] = useState<RetentionPurgesView | null>(initial);
  // Busy per purge: starting one never blocks the other
  const [busy, setBusy] = useState<ReadonlySet<RetentionPurge>>(new Set());
  const [notice, setNotice] = useState<Partial<Record<RetentionPurge, { text: string; error: boolean }>>>({});
  // No first read (the page could not load the runs): say so, read again at once, and offer Retry
  const [readFailed, setReadFailed] = useState(initial === null);
  // Signed out or no longer allowed: polling stops until the page is reloaded
  const [stopped, setStopped] = useState(false);
  const [confirming, setConfirming] = useState<RetentionPurge | null>(null);
  const reading = useRef(false);

  const refresh = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    // The passkey step-up navigates away: no failed read is shown, and no more reads go out meanwhile
    let navigating = false;
    try {
      const result = await read();
      if (result.ok) {
        setView(result.data);
        setReadFailed(false);
      } else {
        logger.warn('[platform-settings] Purge runs not read', { status: result.status });
        setReadFailed(true);
        if (result.status === 401 || result.status === 403) setStopped(true);
      }
    } catch (e) {
      if (isNavigation(e)) {
        navigating = true;
        return;
      }
      logger.warn('[platform-settings] Purge runs read failed', { error: e instanceof Error ? e.message : String(e) });
      setReadFailed(true);
    } finally {
      if (!navigating) reading.current = false;
    }
  }, [read]);

  // The page had no runs to show: read them once on arrival
  useEffect(() => {
    if (initial === null) void refresh();
  }, [initial, refresh]);

  // Live while a run is open: read again until every run has finished
  const open = anyOpen(view) && !stopped;
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => void refresh(), PURGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [open, refresh]);

  const setBusyFor = (purge: RetentionPurge, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(purge);
      else next.delete(purge);
      return next;
    });

  async function run(purge: RetentionPurge) {
    // The passkey step-up navigates away: the button stays busy until the page goes
    let navigating = false;
    setBusyFor(purge, true);
    setNotice((current) => ({ ...current, [purge]: undefined }));
    const say = (text: string, error: boolean) => setNotice((current) => ({ ...current, [purge]: { text, error } }));
    try {
      const result = await start(purge);
      if (!result.ok) {
        logger.warn('[platform-settings] Purge not started', { purge, status: result.status });
        if (result.status >= 500) reportError(new Error(result.error), { shown: true, status: result.status, extra: { action: 'retention-purge', purge } });
        say(result.status === 401 ? t('errors.notAuthenticated') : t('platformSettings.retentionPurge.startFailed'), true);
        return;
      }
      setView((current) => withRun(current, result.data.run, mayRun));
      setReadFailed(false);
      setStopped(false);
      say(t(result.data.existing ? 'platformSettings.retentionPurge.alreadyRunning' : 'platformSettings.retentionPurge.started'), false);
    } catch (e) {
      if (isNavigation(e)) {
        navigating = true;
        return;
      }
      reportError(e, { shown: true, extra: { action: 'retention-purge', purge } });
      say(t('platformSettings.retentionPurge.startFailed'), true);
    } finally {
      if (!navigating) setBusyFor(purge, false);
    }
  }

  const canRun = view?.canRun === true || (view === null && mayRun);

  return (
    <div className="mt-6 border-t border-border pt-4" data-testid="retention-purges">
      <h3 id={`${ids}-title`} className="text-sm font-semibold text-fg mb-1">
        {t('platformSettings.retentionPurge.title')}
      </h3>
      <p className="text-sm text-fg-muted mb-3">{t('platformSettings.retentionPurge.intro')}</p>
      {readFailed && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-danger-fg mb-2" data-testid="retention-purge-read-failed">
          <span>{t('platformSettings.retentionPurge.readFailed')}</span>
          <button type="button" className={secondaryButtonClass} onClick={() => void refresh()} data-testid="retention-purge-read-retry">
            {t('common.retry')}
          </button>
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        {RETENTION_PURGES.map((purge) => (
          <PurgeRow
            key={purge}
            purge={purge}
            run={view?.runs[purge] ?? null}
            canRun={canRun}
            busy={busy.has(purge)}
            notice={notice[purge] ?? null}
            onRun={() => setConfirming(purge)}
          />
        ))}
      </div>
      {confirming && (
        <ConfirmDialog
          open
          danger
          title={t('platformSettings.retentionPurge.confirmTitle', { purge: t(PURGE_TITLE[confirming]) })}
          body={t(confirming === 'restorable' ? 'platformSettings.retentionPurge.confirmBodyRestorable' : 'platformSettings.retentionPurge.confirmBodyErrors')}
          confirmLabel={t('platformSettings.retentionPurge.run')}
          testId="retention-purge-confirm"
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const purge = confirming;
            setConfirming(null);
            void run(purge);
          }}
        />
      )}
    </div>
  );
}

function PurgeRow({
  purge,
  run,
  canRun,
  busy,
  notice,
  onRun,
}: {
  purge: RetentionPurge;
  run: RetentionPurgeRun | null;
  canRun: boolean;
  busy: boolean;
  notice: { text: string; error: boolean } | null;
  onRun: () => void;
}) {
  const { t } = useLanguage();
  const ids = useId();
  const running = isOpen(run);
  const progress = run ? progressOf(run) : null;
  const jobId = run ? waitingJobId(run) : null;
  const step = (s: keyof typeof STEP_LABEL) => t(STEP_LABEL[s]);

  return (
    <HelpCard
      help="platform-settings.purge"
      className="rounded border border-border p-4 flex flex-col gap-2"
      aria-labelledby={`${ids}-title`}
      data-testid={`retention-purge-${purge}`}
      data-status={run?.status ?? 'none'}
    >
      <div className="flex items-center gap-1">
        <h4 id={`${ids}-title`} className="text-sm font-semibold text-fg">
          {t(PURGE_TITLE[purge])}
        </h4>
        {purge === 'restorable' ? <HelpTip id="platform.retention.purgeRestorable" /> : <HelpTip id="platform.retention.purgeErrors" />}
      </div>
      <p className="text-xs text-fg-muted">{t(PURGE_SCHEDULE[purge])}</p>

      {run ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
            <Chip data-help-exempt="the adjacent purge status HelpTip explains these states" tone={STATUS_TONE[run.status]} testId={`retention-purge-${purge}-status`}>
              {t(STATUS_LABEL[run.status])}
            </Chip>
            <HelpTip id="platform.retention.purgeStatus" />
            <span data-testid={`retention-purge-${purge}-started`}>
              {run.actorId
                ? fillNodes(t('platformSettings.retentionPurge.byAdmin'), { actor: <UserName id={run.actorId} showEmail={false} />, date: <LocalTime value={run.createdAt} withTime /> })
                : fillNodes(t('platformSettings.retentionPurge.bySchedule'), { date: <LocalTime value={run.createdAt} withTime /> })}
            </span>
          </div>

          {progress && (
            <div className="flex items-center gap-2">
              <div
                data-help-exempt="the adjacent purge progress HelpTip explains the bar"
                role="progressbar"
                aria-label={t('platformSettings.retentionPurge.progressLabel', { purge: t(PURGE_TITLE[purge]) })}
                aria-valuemin={0}
                aria-valuemax={progress.max}
                aria-valuenow={progress.value}
                aria-valuetext={t('platformSettings.retentionPurge.progress', { done: progress.value, total: progress.max })}
                className="h-2 flex-1 overflow-hidden rounded bg-surface-2 border border-border"
                data-testid={`retention-purge-${purge}-progress`}
              >
                <div data-help-exempt="visual fill of the labelled progress bar" className={`h-full ${run.status === 'failed' ? 'bg-danger-border' : 'bg-accent'}`} style={{ width: `${progress.max ? Math.round((progress.value / progress.max) * 100) : 0}%` }} />
              </div>
              <HelpTip id="platform.retention.purgeProgress" />
            </div>
          )}
          {progress && (
            <p className="text-sm text-fg" data-testid={`retention-purge-${purge}-progress-text`}>
              {t('platformSettings.retentionPurge.progress', { done: progress.value, total: progress.max })}
              {progress.current && ` · ${t('platformSettings.retentionPurge.current', { step: step(progress.current) })}`}
            </p>
          )}
          {jobId && (
            <p className="text-sm text-fg-muted" data-testid={`retention-purge-${purge}-job`}>
              {t('platformSettings.retentionPurge.waitingJob')}{' '}
              <Link href={PURGE_JOB_HREF} className="text-link underline-offset-2 hover:underline">
                {t('platformSettings.retentionPurge.openJob')}
              </Link>
            </p>
          )}

          {stepResults(run).some((r) => r.done) && (
            <ul className="space-y-1 text-sm text-fg-muted" data-testid={`retention-purge-${purge}-steps`}>
              {stepResults(run)
                .filter((r) => r.done)
                .map(({ step: s, result }) => (
                  <li key={s} data-step={s} data-code={result.code ?? undefined} className={result.code ? 'text-danger-fg' : undefined}>
                    {/* What it removed, what it could not, and why it failed, in the reader's language */}
                    {t('platformSettings.retentionPurge.stepDone', { step: step(s), count: result.purged })}
                    {result.failed > 0 && ` ${t('platformSettings.retentionPurge.stepNotDeleted', { count: result.failed })}`}
                    {failureOf(result) && failureOf(result) !== 'not_deleted' && ` ${t(REASON_LABEL[failureOf(result)!])}`}
                    {/* The raw error is technical detail for roles with ops:read (admin-api sends "hidden" to others) */}
                    {result.error && result.error !== 'hidden' && (
                      <span className="block text-xs text-fg-muted break-words" dir="ltr" data-testid={`retention-purge-${purge}-step-detail`}>
                        {result.error}
                      </span>
                    )}
                  </li>
                ))}
            </ul>
          )}

          {run.status === 'failed' && (
            <p role="alert" className="text-sm text-danger-fg" data-testid={`retention-purge-${purge}-failed`}>
              {/* Only super admins have the button: others are told what happens next instead */}
              {t(canRun ? 'platformSettings.retentionPurge.failed' : 'platformSettings.retentionPurge.failedNoRun')}
            </p>
          )}
          {run.finishedAt && (
            <p className="text-xs text-fg-muted" data-testid={`retention-purge-${purge}-finished`}>
              {fillNodes(t('platformSettings.retentionPurge.finished'), { date: <LocalTime value={run.finishedAt} withTime /> })}
            </p>
          )}
        </>
      ) : (
        <p className="text-sm text-fg-muted" data-testid={`retention-purge-${purge}-never`}>
          {t('platformSettings.retentionPurge.never')}
        </p>
      )}

      {canRun && (
        <div className="flex items-center gap-2 mt-1">
          <button
            type="button"
            className={secondaryButtonClass}
            onClick={onRun}
            disabled={busy || running}
            aria-describedby={notice ? `${ids}-notice` : undefined}
            data-testid={`retention-purge-${purge}-run`}
          >
            {busy ? t('platformSettings.retentionPurge.starting') : running ? t('platformSettings.retentionPurge.runningButton') : t('platformSettings.retentionPurge.run')}
          </button>
          <HelpTip id="platform.retention.purgeNow" />
        </div>
      )}
      {notice && (
        <p id={`${ids}-notice`} role={notice.error ? 'alert' : 'status'} className={`text-sm ${notice.error ? 'text-danger-fg' : 'text-fg-muted'}`} data-testid={`retention-purge-${purge}-notice`}>
          {notice.text}
        </p>
      )}
    </HelpCard>
  );
}
