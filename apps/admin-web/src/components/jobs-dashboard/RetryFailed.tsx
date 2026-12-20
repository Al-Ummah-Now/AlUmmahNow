'use client';

/** "Retry all failed", one pipeline at a time (owner decision, 13 December 2026): it counts first, then asks with the count and the pipeline. */
import { useEffect, useState } from 'react';
import { type JobActionSettings, type JobBulkPreview, type JobBulkRun, type JobPipeline } from '@al-ummah/shared-types';
import { ConfirmDialog } from '@/components/content/actions';
import { smallButtonClass } from '@/components/content/parts';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { reportError } from '@/lib/errors/reporter';
import { count } from '@/lib/jobs/numbers';
import { jobsFrom } from '@/lib/jobs/query';
import { pipelineText } from '@/lib/jobs/words';
import { AdminClientError, jobsRequest } from '@/lib/list/api-client';
import { apiErrorMessage } from '@/lib/brand';

const CHECK_MS = 3000;

export function RetryFailed({ settings, pipeline, channel, hours, stale, onStarted }: { settings: JobActionSettings; pipeline?: JobPipeline; channel?: string; hours?: number; stale: boolean; onStarted: () => void }) {
  const { t, locale } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<JobBulkPreview | null>(null);
  const [run, setRun] = useState<JobBulkRun | null>(null);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  useEffect(() => {
    setPreview(null);
    setMessage(null);
  }, [pipeline, channel, hours]);

  const fail = (e: unknown) => {
    const { status, code } = e instanceof AdminClientError ? e : { status: 0, code: undefined };
    reportError(e, { shown: true, status });
    setMessage({ text: t('jobsDash.action.error', { error: apiErrorMessage(code ?? 'unavailable', status || 503, locale) }), bad: true });
  };
  const ask = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const p = await jobsRequest<JobBulkPreview>('POST', 'retry-failed/preview', { body: { pipeline, channelId: channel, from: jobsFrom({ hours }, Date.now()) } });
      if (p.count) setPreview(p);
      else setMessage({ text: [t('jobsDash.bulk.nothing', { pipeline: pipelineText(t, p.pipeline) }), ...skippedLines(p)].join(' '), bad: false });
    } catch (e) {
      fail(e);
    }
    setBusy(false);
  };
  const start = async (p: JobBulkPreview) => {
    setPreview(null);
    setBusy(true);
    try {
      setRun(await jobsRequest<JobBulkRun>('POST', 'retry-failed', { body: { previewId: p.id } }));
      onStarted();
    } catch (e) {
      fail(e);
    }
    setBusy(false);
  };
  const skippedLines = (p: JobBulkPreview): string[] => Object.entries(p.skipped).filter(([, n]) => n).map(([why, n]) => t(`jobsDash.bulk.skipped.${why}` as MessageKey, { count: n }));

  // The run works from the queue: asked how it goes until it ends, in a visible tab
  const open = run !== null && (run.state === 'queued' || run.state === 'running');
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      jobsRequest<JobBulkRun>('GET', `retry-failed/${run.id}`).then(setRun, () => undefined);
    }, CHECK_MS);
    return () => window.clearInterval(timer);
  }, [open, run?.id]);

  if (!settings.on) return null;
  const off = pipeline !== undefined && !settings.pipelines.includes(pipeline);
  const why = !pipeline ? t('jobsDash.bulk.choose') : off ? t('jobsDash.bulk.off') : null;
  const n = (v: number) => count(locale, v);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="jobs-bulk">
      <button type="button" className={smallButtonClass} disabled={!!why || stale || busy || open} aria-describedby={why ? 'jobs-bulk-why' : undefined} onClick={() => void ask()} data-testid="jobs-retry-all">
        {busy ? t('jobsDash.bulk.counting') : t('jobsDash.bulk.button')}
      </button>
      {why && <span id="jobs-bulk-why" className="text-xs text-fg-muted" data-testid="jobs-bulk-why">{why}</span>}
      <span role="status" className="text-sm" data-testid="jobs-bulk-status">
        {run && t(open ? 'jobsDash.bulk.running' : 'jobsDash.bulk.finished', { pipeline: pipelineText(t, run.pipeline), done: n(run.done), total: n(run.total), rejected: n(run.rejected), failed: n(run.failed) })}
        {message && <span className={message.bad ? 'text-danger-fg' : ''}>{message.text}</span>}
      </span>
      {preview && (
        <ConfirmDialog
          open
          testId="jobs-retry-all"
          title={t('jobsDash.bulk.title')}
          body={t('jobsDash.bulk.body', { count: preview.count, pipeline: pipelineText(t, preview.pipeline) })}
          bullets={[...(channel || hours ? [t('jobsDash.bulk.filtered')] : []), ...skippedLines(preview)]}
          confirmLabel={t('jobsDash.bulk.confirm', { count: preview.count })}
          filledConfirm
          onCancel={() => setPreview(null)}
          onConfirm={() => void start(preview)}
        />
      )}
    </div>
  );
}
