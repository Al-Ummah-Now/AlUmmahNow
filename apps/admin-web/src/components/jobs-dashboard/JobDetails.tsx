'use client';

/** One job: why it is where it is, the current attempt's log, the attempts before it, and what may be done. */
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { isOpenJobState, type JobActionName, type JobAttempt, type JobAttemptLog, type JobAttemptsPage, type JobCommand, type JobDetail, type JobExport, type JobLine } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { ConfirmButton } from '@/components/content/actions';
import { Chip } from '@/components/content/parts';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { ErrorAlert, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { reportError } from '@/lib/errors/reporter';
import { count, money, share } from '@/lib/jobs/numbers';
import { useRefresher } from '@/lib/jobs/useRefresher';
import { attemptText, eventText, pipelineText, reasonText, stateText, stateTone } from '@/lib/jobs/words';
import { AdminClientError, jobsRequest } from '@/lib/list/api-client';
import { panelClass, useJobNames, whyText } from './parts';
import { apiErrorMessage } from '@/lib/brand';

const pathOf = (id: string, rest = '') => `job/${encodeURIComponent(id)}${rest}`;
const problem = (e: unknown) => (e instanceof AdminClientError ? { status: e.status, code: e.code } : { status: 0, code: undefined });

function Lines({ lines, bad }: { lines: JobLine[]; bad: boolean }) {
  const { t, locale } = useLanguage();
  return (
    <ol className="divide-y divide-border rounded-lg bg-surface-2" data-testid="job-lines">
      {lines.map((line, i) => (
        <li key={`${line.at}-${line.code}-${i}`} className="flex flex-wrap gap-x-6 gap-y-1 p-3">
          <LocalTime className="text-fg-muted tabular-nums" clock withTime value={line.at} />
          <span className={bad && i === lines.length - 1 ? 'text-danger-fg' : ''}>
            {eventText(t, line)}
            {line.code === 'progress' && line.progress !== null && ` ${share(locale, line.progress / 100)}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** A log with more lines than one answer holds gets the rest on request */
function AttemptLog({ jobId, log }: { jobId: string; log: JobAttemptLog }) {
  const { t } = useLanguage();
  const [more, setMore] = useState<{ lines: JobLine[]; after: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const after = more ? more.after : log.nextAfter;
  const load = async () => {
    setFailed(false);
    try {
      const next = await jobsRequest<JobAttemptLog>('GET', pathOf(jobId, `/attempts/${log.seq}/events`), { query: { after: after ?? undefined } });
      setMore({ lines: [...(more?.lines ?? []), ...next.lines], after: next.nextAfter });
    } catch (e) {
      reportError(e, { shown: true, status: problem(e).status });
      setFailed(true);
    }
  };
  const lines = [...log.lines, ...(more?.lines ?? [])];
  if (!lines.length) return <p className="text-fg-muted">{t('jobsDash.detail.noLines')}</p>;
  return (
    <div className="space-y-2">
      <Lines lines={lines} bad={stateTone(log.state) === 'bad' && !after} />
      {after && (
        <button type="button" className={linkClass} onClick={() => void load()}>
          {t('jobsDash.detail.moreLines')}
        </button>
      )}
      {failed && <ErrorAlert>{t('jobsDash.detail.failed')}</ErrorAlert>}
    </div>
  );
}

function OldAttempt({ jobId, attempt }: { jobId: string; attempt: JobAttempt }) {
  const { t, locale } = useLanguage();
  const [log, setLog] = useState<JobAttemptLog | null>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const toggle = async () => {
    setOpen(!open);
    if (open || log) return;
    setFailed(false);
    try {
      setLog(await jobsRequest<JobAttemptLog>('GET', pathOf(jobId, `/attempts/${attempt.seq}/events`)));
    } catch (e) {
      reportError(e, { shown: true, status: problem(e).status });
      setFailed(true);
    }
  };
  const at = attempt.finishedAt ?? attempt.startedAt;
  return (
    <li className="space-y-2 py-3" data-testid="job-old-attempt">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-medium">{t('jobsDash.attempt', { n: count(locale, attempt.seq) })}</span>
        {at !== null && <LocalTime withTime value={at} className="text-fg-muted" />}
        <span>{attempt.reason ? reasonText(t, attempt.reason) : stateText(t, attempt.state)}</span>
        <button type="button" className={linkClass} aria-expanded={open} onClick={() => void toggle()}>
          {open ? t('jobsDash.detail.hideLog') : t('jobsDash.detail.showLog')}
        </button>
      </div>
      {open && log && <AttemptLog jobId={jobId} log={log} />}
      {open && failed && <ErrorAlert>{t('jobsDash.detail.failed')}</ErrorAlert>}
    </li>
  );
}

/** Closed, and not read, until asked for */
function PreviousAttempts({ job }: { job: JobDetail }) {
  const { t, locale } = useLanguage();
  const [page, setPage] = useState<JobAttemptsPage | null>(null);
  const [failed, setFailed] = useState(false);
  const load = async (before?: number) => {
    setFailed(false);
    try {
      const next = await jobsRequest<JobAttemptsPage>('GET', pathOf(job.id, '/attempts'), { query: { before } });
      setPage((was) => ({ attempts: [...(before ? (was?.attempts ?? []) : []), ...next.attempts], nextBefore: next.nextBefore }));
    } catch (e) {
      reportError(e, { shown: true, status: problem(e).status });
      setFailed(true);
    }
  };
  return (
    <details onToggle={(e) => e.currentTarget.open && !page && void load()} data-testid="job-previous">
      <summary className={`${linkClass} cursor-pointer`}>{t('jobsDash.detail.previous', { count: count(locale, job.previousAttempts) })}</summary>
      {page && (
        <ul className="divide-y divide-border">
          {page.attempts.map((a) => (
            <OldAttempt key={a.seq} jobId={job.id} attempt={a} />
          ))}
        </ul>
      )}
      {page?.nextBefore && (
        <button type="button" className={linkClass} onClick={() => void load(page.nextBefore!)}>
          {t('jobsDash.detail.moreAttempts')}
        </button>
      )}
      {failed && <ErrorAlert>{t('jobsDash.detail.failed')}</ErrorAlert>}
    </details>
  );
}

export interface DetailsHandle {
  hint: () => void;
  now: () => void;
}

export const JobDetails = forwardRef<DetailsHandle, { id: string; live: boolean; backHref: string; onBack: () => void; onRead: (read: { asOf: number } | { status: number }) => void; stale: boolean }>(function JobDetails({ id, live, backHref, onBack, onRead, stale }, ref) {
  const { t, locale } = useLanguage();
  const [job, setJob] = useState<JobDetail | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [busy, setBusy] = useState<JobActionName | 'export' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  /** One key per action on one run: pressed again after a lost answer, it is the same request */
  const keys = useRef(new Map<string, string>());

  const refresher = useRefresher({
    gapMs: 1000,
    live,
    run: async () => {
      try {
        const next = await jobsRequest<JobDetail>('GET', pathOf(id));
        // Never back to an earlier state of the job
        setJob((was) => (was && was.revision > next.revision && was.generation >= next.generation ? was : next));
        setFailed(null);
        onRead({ asOf: next.asOf });
      } catch (e) {
        const { status } = problem(e);
        if (failed === null) reportError(e, { shown: true, status });
        // What may no longer be seen goes away; anything else keeps the last reading
        if (status === 401 || status === 403 || status === 404) setJob(null);
        setFailed(status);
        onRead({ status });
      }
    },
  });
  useImperativeHandle(ref, () => ({ hint: () => refresher.hint(), now: () => refresher.now() }), [refresher]);
  const shown = job !== null;
  useEffect(() => {
    if (shown) titleRef.current?.focus({ preventScroll: true });
  }, [shown]);

  const act = async (action: JobActionName) => {
    if (!job) return;
    const name = `${action}:${job.generation}:${action === 'retry' ? job.revision : ''}`;
    if (!keys.current.has(name)) keys.current.set(name, crypto.randomUUID());
    setBusy(action);
    setError(null);
    try {
      const command = await jobsRequest<JobCommand>('POST', pathOf(id, `/${action}`), { body: { generation: job.generation, revision: job.revision }, headers: { 'Idempotency-Key': keys.current.get(name)! } });
      setJob((was) => (was ? { ...was, command, actions: { retry: { allowed: false, why: 'pending' }, cancel: { allowed: false, why: 'pending' } } } : was));
    } catch (e) {
      const { status, code } = problem(e);
      if (status >= 500 || !status) reportError(e, { shown: true, status });
      setError(t('jobsDash.action.error', { error: apiErrorMessage(code ?? 'unavailable', status || 503, locale) }));
    }
    setBusy(null);
    refresher.now();
  };
  const download = async () => {
    setBusy('export');
    setError(null);
    try {
      const file = await jobsRequest<JobExport>('GET', pathOf(id, '/export'));
      const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `job-${id.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 100)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      const { status, code } = problem(e);
      reportError(e, { shown: true, status });
      setError(t('jobsDash.action.error', { error: apiErrorMessage(code ?? 'unavailable', status || 503, locale) }));
    }
    setBusy(null);
  };

  const back = (
    <a
      href={backHref}
      className={linkClass}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
        e.preventDefault();
        onBack();
      }}
      data-testid="job-back"
    >
      {t('jobsDash.detail.back')}
    </a>
  );
  return (
    <HelpCard help="operations.jobs-detail" className={`${panelClass} space-y-4 p-5`} data-testid="job-details">
      <div className="flex flex-wrap justify-between gap-2">
        {back}
        <bdi dir="ltr" className="break-all font-mono text-xs text-fg-muted">
          {id}
        </bdi>
      </div>
      {job ? (
        <Body job={job} titleRef={titleRef} busy={busy} error={error} stale={stale || failed !== null} act={act} download={download} />
      ) : failed !== null ? (
        <ErrorAlert testId="job-error">
          {failed === 404 ? t('jobsDash.detail.gone') : failed === 403 ? t('jobsDash.forbidden') : t('jobsDash.detail.failed')}{' '}
          {failed !== 404 && failed !== 403 && (
            <button type="button" className={linkClass} onClick={() => refresher.now()}>
              {t('jobsDash.retry')}
            </button>
          )}
        </ErrorAlert>
      ) : (
        <p role="status" data-testid="job-loading">
          {t('jobsDash.detail.loading')}
        </p>
      )}
    </HelpCard>
  );
});

function Body({ job, titleRef, busy, error, stale, act, download }: { job: JobDetail; titleRef: React.RefObject<HTMLHeadingElement | null>; busy: string | null; error: string | null; stale: boolean; act: (a: JobActionName) => Promise<void>; download: () => Promise<void> }) {
  const { t, locale } = useLanguage();
  const { title, under } = useJobNames(job);
  const bad = stateTone(job.state) === 'bad';
  const why = whyText(t, job);
  const doing = [why, attemptText(t, locale, job)].filter(Boolean).join(t('common.sep'));
  const { retry, cancel } = job.actions;
  // The one action that fits the state, when it is not offered: say why
  const block = bad ? retry : isOpenJobState(job.state) ? cancel : null;
  const blocked = block && !block.allowed && block.why && block.why !== 'state' && block.why !== 'actions_off' && !(block.why === 'pending' && job.command) ? block.why : null;
  const command = job.command;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <h2 ref={titleRef} tabIndex={-1} className="text-2xl font-bold focus:outline-none" data-testid="job-title">
          <bdi>{title}</bdi>
        </h2>
        <Chip tone={stateTone(job.state)} help="operations.jobs-state" testId="job-state">
          {stateText(t, job.state)}
        </Chip>
      </div>
      <p>
        {[pipelineText(t, job.pipeline), under].filter(Boolean).join(t('common.sep'))}
      </p>
      {bad ? (
        <div className="space-y-1 rounded-lg border border-danger-border bg-surface-2 p-4 border-s-4" data-testid="job-reason" data-help-exempt="the reason box of the job card; the card's own help covers it">
          <p className="text-sm text-fg-muted">{t('jobsDash.detail.reason')}</p>
          <p className="font-semibold">{why ?? reasonText(t, 'unknown')}</p>
          <p>{t('jobsDash.detail.usedUp')}</p>
          {job.links.errors && (
            <Link href={job.links.errors} className={linkClass} data-testid="job-errors">
              {t('jobsDash.detail.openErrors')}
            </Link>
          )}
        </div>
      ) : (
        <p className="text-fg-muted" data-testid="job-now">
          {doing}
          {job.nextRunAt !== null && isOpenJobState(job.state) && (
            <>
              {doing && t('common.sep')}
              {t('jobsDash.nextTry')} <LocalTime withTime value={job.nextRunAt} />
            </>
          )}
        </p>
      )}
      <h3 className="font-semibold">{job.current ? t('jobsDash.detail.currentN', { n: count(locale, job.current.seq) }) : t('jobsDash.detail.current')}</h3>
      {job.current ? <AttemptLog key={job.current.seq} jobId={job.id} log={job.current} /> : <p className="text-fg-muted">{t('jobsDash.detail.noLines')}</p>}
      {job.partial && <p className="text-xs text-fg-muted">{t('jobsDash.detail.partial')}</p>}
      {job.previousAttempts > 0 && <PreviousAttempts key={job.previousAttempts} job={job} />}
      {job.spendMicros > 0 && <p className="text-fg-muted">{t('jobsDash.detail.spend', { cost: money(locale, job.spendMicros) })}</p>}
      <div role="status" data-testid="job-command">
        {command && (command.state === 'queued' || command.state === 'running') && <p>{t(`jobsDash.action.asked.${command.action}` as MessageKey)}</p>}
        {command?.state === 'rejected' && <p>{t(`jobsDash.action.rejected.${command.action}` as MessageKey, { reason: reasonText(t, command.reason ?? 'unknown') })}</p>}
        {command?.state === 'failed' && <p className="text-danger-fg">{t(`jobsDash.action.failed.${command.action}` as MessageKey)}</p>}
      </div>
      {error && <ErrorAlert testId="job-action-error">{error}</ErrorAlert>}
      {blocked && (
        <p className="text-fg-muted" data-testid="job-blocked">
          {t(`jobsDash.action.why.${blocked}` as MessageKey)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-4">
        {retry.allowed && (
          <button type="button" className={primaryButtonClass} disabled={stale || busy !== null} onClick={() => void act('retry')} data-testid="job-retry">
            {t('jobsDash.retry')}
          </button>
        )}
        {cancel.allowed && (
          <ConfirmButton
            testId="job-cancel"
            label={t('jobsDash.detail.cancel')}
            title={t('jobsDash.detail.cancelTitle')}
            body={t('jobsDash.detail.cancelBody')}
            confirmLabel={t('jobsDash.detail.cancel')}
            cancelLabel={t('jobsDash.detail.keep')}
            disabled={stale || busy !== null}
            buttonClassName={secondaryButtonClass}
            onConfirm={() => act('cancel')}
          />
        )}
        <button type="button" className={linkClass} disabled={busy !== null} onClick={() => void download()} data-testid="job-export">
          {busy === 'export' ? t('jobsDash.detail.exporting') : t('jobsDash.detail.export')}
        </button>
        {job.links.item && (
          <Link href={job.links.item} className={linkClass} data-testid="job-item">
            {t('jobsDash.detail.item')}
          </Link>
        )}
        {job.links.source && (
          <Link href={job.links.source} className={linkClass} data-testid="job-source">
            {t('jobsDash.detail.source')}
          </Link>
        )}
      </div>
    </>
  );
}
