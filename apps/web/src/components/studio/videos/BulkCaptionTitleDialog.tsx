'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { CAPTION_TITLE_PREVIEW_BATCH, fillTemplate, type BulkCaptionTitleChoice, type BulkCaptionTitleItem, type BulkCaptionTitleJob, type BulkCaptionTitlePreview } from '@al-ummah/shared-types';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { bulkCaptionTitles } from '@/lib/api/bulk-caption-titles';
import { bulkCaptionTitleText } from '@/lib/bulk-caption-title-text';

const ROWS = 16;
const running = (job: BulkCaptionTitleJob) => ['queued', 'running', 'retrying'].includes(job.status);
const reviewable = (row: BulkCaptionTitlePreview) => row.status === 'ready';

function CaptionTitlePreviewRow({ row, title, text, checked, onChange }: {
  row: Extract<BulkCaptionTitlePreview, { status: 'ready' }>;
  title: string;
  text: ReturnType<typeof bulkCaptionTitleText>;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const headingId = useId();
  const actionId = useId();
  return (
    <li className="min-w-0 rounded-md border border-border p-3" data-testid="studio-caption-titles-preview-row">
      <h3 id={headingId} className="text-start text-sm font-semibold [overflow-wrap:anywhere]"><bdi>{title}</bdi></h3>
      <label className="flex min-h-8 items-center gap-2 text-sm">
        <input type="checkbox" aria-labelledby={`${actionId} ${headingId}`} checked={checked} onChange={(event) => onChange(event.target.checked)} />
        <span id={actionId}>{row.handSet ? text.overwrite : text.use}</span>
      </label>
      {row.handSet && <p className="mb-1 text-sm" data-testid="studio-caption-titles-hand-set">{text.handSet}</p>}
      <table aria-labelledby={headingId} className="w-full table-fixed rounded-md bg-muted text-start text-sm [&_td]:px-1.5 [&_td]:py-1 [&_td]:align-top [&_td]:[overflow-wrap:anywhere] [&_th]:px-1.5 [&_th]:py-1 [&_th]:text-start [&_th]:align-top">
        <colgroup><col className="w-[4.5rem]" /><col /><col /></colgroup>
        <thead><tr>
          <th scope="col"><span className="sr-only">{text.language}</span></th>
          <th scope="col">{text.current}</th>
          <th scope="col">{text.suggested}</th>
        </tr></thead>
        <tbody>
          {(['en', 'ar'] as const).filter((language) => row.current[language] || row.suggestion[language]).map((language) => (
            <tr key={language} data-language={language} className="border-t border-border">
              <th scope="row" className="text-xs font-medium">{text[language]}</th>
              <td><bdi lang={language}>{row.current[language] ?? '—'}</bdi></td>
              <td className="font-medium"><bdi lang={language}>{row.suggestion[language] ?? '—'}</bdi></td>
            </tr>
          ))}
        </tbody>
      </table>
    </li>
  );
}

interface Props {
  locale: string;
  channelId: string;
  ids: string[] | null;
  labels: ReadonlyMap<string, string>;
  onClose: () => void;
  onChanged: () => void;
}

export function BulkCaptionTitleDialog({ locale, channelId, ids, labels, onClose, onChanged }: Props) {
  const text = bulkCaptionTitleText(locale);
  const [preview, setPreview] = useState<BulkCaptionTitlePreview[] | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [showJob, setShowJob] = useState(false);
  const [job, setJob] = useState<BulkCaptionTitleJob | null>(null);
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const operation = useRef('');
  const retryOperation = useRef<{ jobId: string; operationId: string } | null>(null);
  const reviewedLabels = useRef<ReadonlyMap<string, string>>(new Map());
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const storageKey = `studio-caption-titles:${channelId}`;
  const activeJob = job && running(job) ? job.id : null;

  useEffect(() => {
    let cancelled = false;
    const id = sessionStorage.getItem(storageKey);
    if (id) void bulkCaptionTitles({ action: 'status', channelId, jobId: id })
      .then((response) => {
        if (cancelled || !response.job) return;
        setJob(response.job);
        setShowJob(running(response.job));
        if (!running(response.job)) onChangedRef.current();
      })
      .catch(() => { if (!cancelled) sessionStorage.removeItem(storageKey); });
    return () => { cancelled = true; };
  }, [channelId, storageKey]);

  useEffect(() => {
    if (!ids) return;
    let cancelled = false;
    if (activeJob) {
      setShowJob(true);
      return;
    }
    if (showJob) return;
    setPreview(null);
    setPage(0);
    setError('');
    reviewedLabels.current = labels;
    if (!previewAttempt) operation.current = crypto.randomUUID();
    async function load() {
      const rows: BulkCaptionTitlePreview[] = [];
      for (let at = 0; at < ids!.length && !cancelled; at += CAPTION_TITLE_PREVIEW_BATCH) {
        const part = await bulkCaptionTitles({ action: 'preview', channelId, ids: ids!.slice(at, at + CAPTION_TITLE_PREVIEW_BATCH) });
        rows.push(...(part.preview ?? []));
      }
      if (cancelled) return;
      setChecked(new Set(rows.flatMap((row) => row.status === 'ready' && !row.handSet ? [row.videoId] : [])));
      setPreview(rows);
    }
    void load().catch((e: Error) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  // Preview is tied to the selection captured when the dialog opens.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, channelId, previewAttempt]);

  useEffect(() => {
    if (!activeJob) return;
    let cancelled = false;
    let timeout: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await bulkCaptionTitles({ action: 'status', channelId, jobId: activeJob! });
        if (cancelled || !response.job) return;
        setJob(response.job);
        setError('');
        if (!running(response.job)) {
          onChangedRef.current();
          return;
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'request_failed');
      }
      if (!cancelled) timeout = setTimeout(() => void poll(), 1500);
    }
    void poll();
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [channelId, activeJob]);

  const close = () => {
    if (busy) return;
    setShowJob(false);
    setDetails(false);
    setError('');
    setPreviewAttempt(0);
    setPage(0);
    onClose();
  };

  const apply = async () => {
    if (!preview || busy) return;
    const items = preview.flatMap((row): BulkCaptionTitleChoice[] => {
      if (row.status !== 'ready') return [{ videoId: row.videoId }];
      if (!checked.has(row.videoId)) return [];
      return [{ videoId: row.videoId, review: row.review, ...(row.handSet ? { overwrite: true } : {}) }];
    });
    setBusy(true);
    setError('');
    try {
      const response = await bulkCaptionTitles({ action: 'apply', channelId, operationId: operation.current, items });
      if (response.job) {
        sessionStorage.setItem(storageKey, response.job.id);
        setPage(0);
        setJob(response.job);
        setUndone(new Set());
        setShowJob(true);
        if (!running(response.job)) onChangedRef.current();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'request_failed');
    } finally { setBusy(false); }
  };

  const retry = async () => {
    if (!job || busy) return;
    if (retryOperation.current?.jobId !== job.id) retryOperation.current = { jobId: job.id, operationId: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      const response = await bulkCaptionTitles({ action: 'retry', channelId, ...retryOperation.current });
      if (response.job) {
        sessionStorage.setItem(storageKey, response.job.id);
        setJob(response.job);
        setPage(0);
        retryOperation.current = null;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'request_failed');
    } finally { setBusy(false); }
  };

  const undo = async (item: BulkCaptionTitleItem) => {
    if (!job || busy) return;
    setBusy(true);
    setError('');
    try {
      await bulkCaptionTitles({ action: 'undo', channelId, jobId: job.id, videoId: item.videoId });
      setUndone((seen) => new Set(seen).add(item.videoId));
      onChangedRef.current();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'request_failed');
    } finally { setBusy(false); }
  };

  const shown = preview?.filter(reviewable) ?? [];
  const skipped = preview?.filter((row) => row.status === 'no_suggestion').length ?? 0;
  const previewFailed = (preview?.length ?? 0) - shown.length - skipped;
  const visibleJob = showJob ? job : null;
  const reviewing = !visibleJob && preview !== null;
  const replacements = visibleJob?.items.filter((item) => item.status === 'replaced').length ?? 0;
  const absent = visibleJob?.items.filter((item) => item.status === 'no_suggestion').length ?? 0;
  const failures = (visibleJob?.items.length ?? 0) - replacements - absent;
  const count = (template: string, value: number) => fillTemplate(locale, template, { count: value });
  const pages = Math.ceil((visibleJob ? visibleJob.items.length : shown.length) / ROWS);
  const pagination = pages > 1 && (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <Button variant="outline" onClick={() => setPage(page - 1)} disabled={!page}>{text.previous}</Button>
      <span>{fillTemplate(locale, text.page, { page: page + 1, total: pages })}</span>
      <Button variant="outline" onClick={() => setPage(page + 1)} disabled={page + 1 >= pages}>{text.next}</Button>
    </div>
  );

  return (
    <>
      {job && !ids && !showJob && (
        <Button variant="outline" className="mb-3" onClick={() => { setPage(0); setShowJob(true); }} data-testid="studio-caption-titles-history">{text.history}</Button>
      )}
    <Dialog open={!!ids || showJob} onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className={`max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-3xl p-4 sm:p-6 ${reviewing ? 'flex flex-col gap-3 overflow-hidden' : 'overflow-y-auto'}`} dir={locale === 'ar' ? 'rtl' : 'ltr'} data-testid="studio-caption-titles-dialog">
        <div className="shrink-0 space-y-2">
          <DialogTitle className="pe-12">{visibleJob && !activeJob ? text.resultTitle : text.action}</DialogTitle>
          <DialogDescription>{visibleJob ? activeJob ? text.runningDescription : text.resultDescription : text.description}</DialogDescription>
        </div>
        {error && <p role="alert" className="text-sm">{error === 'title_changed' ? text.undoChanged : text.failed}</p>}
        {visibleJob ? (
          <>
            {activeJob ? (
              <p role="status" data-testid="studio-caption-titles-progress">{fillTemplate(locale, text.progress, { count: visibleJob.items.length, total: visibleJob.total })}</p>
            ) : (
              <>
                <p role="status" className="flex flex-wrap gap-x-3 text-sm font-semibold" data-testid="studio-caption-titles-result">
                  <span>{count(text.replaced, replacements)}</span>
                  <span>{count(text.skipped, absent)}</span>
                  {failures > 0 && <span>{count(text.failedCount, failures)}</span>}
                </p>
                {(visibleJob.status === 'failed' || visibleJob.status === 'cancelled') && <p role="alert" className="text-sm">{text.failed}</p>}
                {visibleJob.items.length > 0 && <Button variant="outline" aria-expanded={details} onClick={() => setDetails(!details)} className="justify-self-start">{text.details}</Button>}
                {details && (
                  <>
                    <ul className="max-h-[36dvh] space-y-2 overflow-y-auto text-sm">
                      {visibleJob.items.slice(page * ROWS, (page + 1) * ROWS).map((item) => (
                        <li key={item.videoId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2">
                          <span dir="auto" className="own-dir min-w-0 break-words">{labels.get(item.videoId) ?? reviewedLabels.current.get(item.videoId) ?? item.videoId}</span>
                          {item.status === 'replaced' && !undone.has(item.videoId) ? (
                            <Button variant="outline" onClick={() => void undo(item)} disabled={busy}>{text.undo}</Button>
                          ) : <span>{item.status === 'replaced' ? text.undone : text[item.status]}</span>}
                        </li>
                      ))}
                    </ul>
                    {pagination}
                  </>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  {(visibleJob.status === 'failed' || visibleJob.status === 'cancelled' || visibleJob.items.some((item) => item.status === 'failed')) &&
                    <Button variant="outline" disabled={busy} onClick={() => void retry()}>{text.retry}</Button>}
                  <Button onClick={close} disabled={busy}>{text.done}</Button>
                </div>
              </>
            )}
          </>
        ) : preview ? (
          <>
            <p className="flex shrink-0 flex-wrap gap-x-3 text-sm font-semibold">
              <span>{count(text.selected, checked.size)}</span>
              {skipped > 0 && <span>{count(text.skipped, skipped)}</span>}
              {previewFailed > 0 && <span>{count(text.failedCount, previewFailed)}</span>}
            </p>
            {shown.length > 0 && (
              <div key={page} className="min-h-0 overflow-y-auto pe-1">
                <ul className="space-y-3">
                  {shown.slice(page * ROWS, (page + 1) * ROWS).map((row) => (
                    <CaptionTitlePreviewRow key={row.videoId} row={row} text={text}
                      title={row.current[locale === 'ar' ? 'ar' : 'en'] ?? reviewedLabels.current.get(row.videoId) ?? row.current.en ?? row.current.ar ?? row.videoId}
                      checked={checked.has(row.videoId)} onChange={(checked) => setChecked((previous) => {
                        const next = new Set(previous);
                        if (checked) next.add(row.videoId); else next.delete(row.videoId);
                        return next;
                      })} />
                  ))}
                </ul>
              </div>
            )}
            <div className="shrink-0 space-y-3">
              {pagination}
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" onClick={close} disabled={busy}>{text.cancel}</Button>
                <Button onClick={() => void apply()} disabled={busy || (!checked.size && !skipped && !previewFailed)} data-testid="studio-caption-titles-confirm">{text.confirm}</Button>
              </div>
            </div>
          </>
        ) : error ? (
          <Button onClick={() => setPreviewAttempt((n) => n + 1)}>{text.retry}</Button>
        ) : <p role="status" className="text-sm">{text.loading}</p>}
      </DialogContent>
    </Dialog>
    </>
  );
}
