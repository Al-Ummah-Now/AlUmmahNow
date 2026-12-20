/**
 * "Translate titles" in Studio's bulk edit: every selected video's Arabic title from its own English
 * one, or the reverse, with descriptions when asked.
 *
 *   choices → a queued run on the server → each video's source and machine translation, editable
 *   → Apply, which is the bulk edit's own save (batches, per-video results, Retry, Undo)
 *
 * The run goes on when the panel is closed; its id is kept per channel so the review can be finished
 * later. A translation the site cannot make yet is only ever "Queued": no limit, budget or time is
 * named here (the reason is on the job in the admin).
 */
'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Languages, RotateCcw } from 'lucide-react';
import {
  BULK_TRANSLATE_FIELDS,
  BULK_TRANSLATE_ROWS,
  VIDEO_DESCRIPTION_MAX,
  VIDEO_TITLE_MAX,
  charCount,
  fillTemplate,
  formatCountNoun,
  otherTitleLanguage,
  textByLanguage,
  type BulkTranslateField,
  type BulkTranslateRow,
  type BulkTranslateRun,
  type BulkTranslateState,
  type TitleLanguage,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { bulkTranslate } from '@/lib/api/bulk-translate';
import { bulkTranslateText } from '@/lib/bulk-translate-text';
import type { BulkEditRequest } from '@/lib/bulk-edit/form';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import type { BulkPanelVideo } from './BulkEditPanel';

const SHOWN = 50;
const POLL_MS = 2000;
const POLL_MAX_MS = 30_000;
const MAX: Record<BulkTranslateField, number> = { title: VIDEO_TITLE_MAX, description: VIDEO_DESCRIPTION_MAX };
const radio = 'inline-flex min-h-11 items-center gap-2 text-sm text-[var(--fanous-color-text-primary)]';
const tick = 'h-5 w-5 shrink-0 accent-[var(--fanous-color-primary)]';
const muted = 'text-xs text-[var(--fanous-color-text-secondary)]';
const storageKey = (channelId: string) => `studio-bulk-translate:${channelId}`;

/** What is offered for review (a field that is settled without a translation has nothing to show). */
const REVIEWED = new Set<BulkTranslateState | undefined>(['queued', 'ready', 'quran', 'failed']);

const stored = {
  get: (channelId: string) => { try { return localStorage.getItem(storageKey(channelId)); } catch { return null; } },
  set: (channelId: string, id: string | null) => {
    try {
      if (id) localStorage.setItem(storageKey(channelId), id);
      else localStorage.removeItem(storageKey(channelId));
    } catch { /* private mode: the run just isn't offered again */ }
  },
};

interface Options {
  /** The panel is open on "Translate titles" */
  active: boolean;
  channelId: string;
  videos: BulkPanelVideo[];
  onApply: (ids: string[], request: BulkEditRequest, channelId: string) => void;
}

/** The body and footer of the panel while it translates. */
export function useBulkTranslate({ active, channelId, videos, onApply }: Options) {
  const { lang } = useLanguage();
  const text = bulkTranslateText(lang);
  const fill = (template: string, params: Record<string, string | number> = {}) => fillTemplate(lang, template, params);
  const { confirm, dialog } = useConfirm();

  const [from, setFrom] = useState<TitleLanguage>('en');
  const [descriptions, setDescriptions] = useState(false);
  const [replace, setReplace] = useState(false);
  const [run, setRun] = useState<BulkTranslateRun | null>(null);
  const [earlier, setEarlier] = useState<BulkTranslateRun | null>(null);
  const [rows, setRows] = useState<Map<string, BulkTranslateRow>>(new Map());
  const [edits, setEdits] = useState<Record<string, Partial<Record<BulkTranslateField, string>>>>({});
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const operation = useRef('');
  /** The run whose texts and edits are held, so leaving the review and coming back keeps them */
  const held = useRef<string | null>(null);

  const open = useCallback((next: BulkTranslateRun | null) => {
    setRun(next);
    setError(false);
    if (!next || next.id === held.current) return;
    held.current = next.id;
    setRows(new Map());
    setEdits({});
    setExcluded(new Set());
    setShowAll(false);
  }, []);

  // Opening the panel starts from the choices, and offers the run left unfinished on this channel
  useEffect(() => {
    if (!active || !channelId) return;
    let gone = false;
    open(null);
    setEarlier(null);
    setReplace(false);
    operation.current = crypto.randomUUID();
    const id = stored.get(channelId);
    if (id) {
      void bulkTranslate({ action: 'status', channelId, jobId: id })
        .then(({ run: found }) => {
          if (gone) return;
          if (found && found.status !== 'cancelled') setEarlier(found);
          else stored.set(channelId, null);
        })
        .catch((e: Error) => { if (e.message === 'job_not_found') stored.set(channelId, null); });
    }
    return () => { gone = true; };
  }, [active, channelId, open]);

  /** The videos each field would be translated for, as the server decides it */
  const eligible = useMemo(() => {
    const wanted = (base: string | null | undefined, localized: BulkPanelVideo['titleLocalized']) => {
      const value = textByLanguage(base, localized);
      return !!value[from].trim() && (replace || !value[otherTitleLanguage(from)].trim());
    };
    return {
      title: videos.filter((v) => wanted(v.title, v.titleLocalized)).map((v) => v.id),
      description: descriptions ? videos.filter((v) => wanted(v.description, v.descriptionLocalized)).map((v) => v.id) : [],
    };
  }, [videos, from, replace, descriptions]);
  const eligibleIds = videos.map((v) => v.id).filter((id) => eligible.title.includes(id) || eligible.description.includes(id));
  const eligibleText = () => {
    const titles = formatCountNoun(lang, eligible.title.length, 'title');
    const texts = formatCountNoun(lang, eligible.description.length, 'description');
    if (!eligibleIds.length) return text.none;
    if (eligible.title.length && eligible.description.length) return fill(text.eligibleBoth, { titles, descriptions: texts });
    return fill(text.eligible, { items: eligible.title.length ? titles : texts });
  };

  const call = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(false);
    try {
      await what();
    } catch (e) {
      setError(true);
      reportError(e, { shown: true, extra: { surface: 'bulk-translate' } });
    } finally {
      setBusy(false);
    }
  };

  const start = () => call(async () => {
    const ids = eligibleIds;
    const { run: started } = await bulkTranslate({ action: 'start', channelId, operationId: operation.current, ids, from, descriptions, replace });
    if (!started) throw new Error('no_run');
    operation.current = crypto.randomUUID();
    if (earlier && earlier.id !== started.id && earlier.status === 'working') void bulkTranslate({ action: 'cancel', channelId, jobId: earlier.id }).catch(() => undefined);
    setEarlier(null);
    stored.set(channelId, started.id);
    logger.info('[BulkTranslate] Started', { runId: started.id, videos: ids.length, from, descriptions, replace });
    open(started);
  });

  const discard = () => call(async () => {
    if (!earlier) return;
    if (earlier.status === 'working') await bulkTranslate({ action: 'cancel', channelId, jobId: earlier.id });
    stored.set(channelId, null);
    setEarlier(null);
  });

  const retry = () => call(async () => {
    if (!run) return;
    const failedIds = run.items.filter((i) => BULK_TRANSLATE_FIELDS.some((f) => i[f] === 'failed')).map((i) => i.videoId);
    const { run: again } = await bulkTranslate({ action: 'retry', channelId, jobId: run.id });
    if (!again) return;
    // Read again once they are translated
    setRows((r) => { const next = new Map(r); failedIds.forEach((id) => next.delete(id)); return next; });
    setRun(again);
  });

  // Progress: often while it moves, rarely while it waits
  const runId = active ? run?.id : undefined;
  const working = run?.status === 'working';
  useEffect(() => {
    if (!runId || !working) return;
    let gone = false;
    let wait = POLL_MS;
    let last = '';
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { run: next } = await bulkTranslate({ action: 'status', channelId, jobId: runId });
        if (gone || !next) return;
        const now = JSON.stringify(next.items);
        wait = now === last ? Math.min(POLL_MAX_MS, wait * 1.5) : POLL_MS;
        last = now;
        setRun(next);
        if (next.status !== 'working') return;
      } catch (e) {
        wait = Math.min(POLL_MAX_MS, wait * 2);
        logger.debug('[BulkTranslate] Progress not read', { error: e instanceof Error ? e.message : String(e) });
      }
      if (!gone) timer = setTimeout(() => void poll(), wait);
    };
    timer = setTimeout(() => void poll(), wait);
    return () => { gone = true; clearTimeout(timer); };
  }, [runId, working, channelId]);

  // The texts, a page at a time, as soon as a video has nothing queued
  const missing = useMemo(() => (run?.items ?? [])
    .filter((i) => !rows.has(i.videoId) && BULK_TRANSLATE_FIELDS.some((f) => REVIEWED.has(i[f]) && i[f] !== 'queued') && !BULK_TRANSLATE_FIELDS.some((f) => i[f] === 'queued'))
    .slice(0, BULK_TRANSLATE_ROWS).map((i) => i.videoId).join(','), [run, rows]);
  useEffect(() => {
    if (!runId || !missing) return;
    let gone = false;
    const ids = missing.split(',');
    bulkTranslate({ action: 'rows', channelId, jobId: runId, ids })
      .then(({ rows: read = [] }) => {
        if (gone) return;
        // One that is gone meanwhile has no texts; it is not asked for again
        const byId = new Map(read.map((r) => [r.videoId, r]));
        setRows((r) => { const next = new Map(r); ids.forEach((id) => next.set(id, byId.get(id) ?? { videoId: id })); return next; });
      })
      .catch((e) => {
        if (gone) return;
        setError(true);
        reportError(e, { shown: true, extra: { surface: 'bulk-translate-rows' } });
      });
    return () => { gone = true; };
  }, [runId, missing, channelId, attempt]);

  // ---- What can be applied -------------------------------------------------
  const valueOf = (id: string, field: BulkTranslateField) => edits[id]?.[field] ?? rows.get(id)?.[field]?.translation ?? '';
  /** Filled or applied since: nothing left to do for this field */
  const isDone = (row: BulkTranslateRow | undefined, field: BulkTranslateField) => {
    const t = row?.[field];
    return !!t && (run?.replace ? t.current.trim() === t.translation.trim() && !!t.translation : !!t.current.trim());
  };
  const items = run?.items ?? [];
  const review = items.map((item) => {
    const row = rows.get(item.videoId);
    const fields = BULK_TRANSLATE_FIELDS.filter((f) => REVIEWED.has(item[f]) && !isDone(row, f) && (item[f] === 'queued' || !row || !!row[f]));
    const usable = fields.filter((f) => {
      if (item[f] === 'queued' || !row?.[f]) return false;
      const value = valueOf(item.videoId, f);
      return !!value.trim() && charCount(value) <= MAX[f];
    });
    return { item, row, fields, usable };
  }).filter((r) => r.fields.length > 0);
  const toApply = review.filter((r) => r.usable.length > 0 && !excluded.has(r.item.videoId));
  const queued = review.filter((r) => r.fields.some((f) => r.item[f] === 'queued')).length;
  const failed = review.filter((r) => r.fields.some((f) => r.item[f] === 'failed')).length;
  const skipped = items.length - review.length;

  const apply = () => {
    if (!run || !toApply.length) return;
    const request: BulkEditRequest = { changes: {}, titles: {}, descriptions: {}, publishAt: {}, translation: { from: run.from, onlyEmpty: !run.replace } };
    for (const { item, usable } of toApply) {
      if (usable.includes('title')) request.titles[item.videoId] = { [run.to]: valueOf(item.videoId, 'title').trim() };
      if (usable.includes('description')) request.descriptions![item.videoId] = { [run.to]: valueOf(item.videoId, 'description').trim() };
    }
    // Everything of the run is applied: nothing to come back to
    if (toApply.length === review.length && !queued && !failed) stored.set(channelId, null);
    // Read again next time: the videos' texts change now
    held.current = null;
    logger.info('[BulkTranslate] Applying', { runId: run.id, videos: toApply.length });
    onApply(toApply.map((r) => r.item.videoId), request, channelId);
  };

  const chooseReplace = async () => {
    const yes = await confirm({ title: text.replaceTitle, description: fill(text.replaceBody), confirmLabel: text.replaceConfirm, cancelLabel: text.replaceKeep, testId: 'bulk-translate-replace-confirm' });
    setReplace(yes);
  };

  const nameOf = (id: string) => {
    const v = videos.find((x) => x.id === id);
    return v?.titleLocalized?.[lang === 'ar' ? 'ar' : 'en'] || v?.title || rows.get(id)?.title?.source || id;
  };

  const errorNote = error && <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]" data-testid="bulk-translate-error">{text.loadFailed}</p>;

  const setup = (
    <div className="space-y-4" data-testid="bulk-translate-setup">
      <p className="text-sm text-[var(--fanous-color-text-secondary)]">{text.intro}</p>
      {earlier && (
        <div className="space-y-2 rounded-lg border border-[var(--fanous-color-primary)] p-3" data-testid="bulk-translate-earlier">
          <p className="text-sm">{text.earlier}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="b b-primary b-sm" disabled={busy} onClick={() => open(earlier)} data-testid="bulk-translate-resume">{text.open}</button>
            <button type="button" className="b b-secondary b-sm" disabled={busy} onClick={() => void discard()} data-testid="bulk-translate-discard">{text.discard}</button>
          </div>
        </div>
      )}
      <fieldset>
        <legend className="text-sm font-semibold">{text.direction}</legend>
        <div className="flex flex-wrap gap-x-6">
          {([['en', text.fromEn], ['ar', text.fromAr]] as const).map(([value, label]) => (
            <label key={value} className={radio}>
              <input type="radio" name="bulk-translate-from" checked={from === value} onChange={() => setFrom(value)} className={tick} data-testid={`bulk-translate-from-${value}`} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="text-sm font-semibold">{text.which}</legend>
        <div className="flex flex-wrap gap-x-6">
          <label className={radio}>
            <input type="radio" name="bulk-translate-which" checked={!replace} onChange={() => setReplace(false)} className={tick} data-testid="bulk-translate-only-empty" />
            {text.onlyEmpty}
          </label>
          <label className={radio}>
            <input type="radio" name="bulk-translate-which" checked={replace} onChange={() => void chooseReplace()} className={tick} data-testid="bulk-translate-replace" />
            {text.replace}
          </label>
        </div>
      </fieldset>
      <fieldset>
        <legend className="text-sm font-semibold">{text.fields}</legend>
        <label className={radio}>
          <input type="checkbox" checked={descriptions} onChange={(e) => setDescriptions(e.target.checked)} className={tick} data-testid="bulk-translate-descriptions" />
          {text.descriptions}
        </label>
      </fieldset>
      <p className="text-sm font-medium" role="status" data-testid="bulk-translate-eligible" data-count={eligible.title.length} data-descriptions={eligible.description.length}>
        {eligibleText()}
      </p>
      {errorNote}
    </div>
  );

  const field = (id: string, name: BulkTranslateField, state: BulkTranslateState | undefined, row: BulkTranslateRow | undefined) => {
    if (!run) return null;
    const inputId = `bulk-translate-${name}-${id}`;
    const source = row?.[name];
    const value = valueOf(id, name);
    const long = charCount(value) > MAX[name];
    const edited = edits[id]?.[name] !== undefined && edits[id]?.[name] !== source?.translation;
    const note = state === 'quran' ? text.stateQuran : state === 'failed' ? text.stateFailed : state === 'ready' && source && !source.translation ? text.stateStale : '';
    const common = {
      id: inputId,
      value,
      dir: run.to === 'ar' ? 'rtl' : 'ltr',
      lang: run.to,
      'aria-invalid': long || undefined,
      'aria-describedby': note || long ? `${inputId}-note` : undefined,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const next = e.target.value;
        setEdits((all) => ({ ...all, [id]: { ...all[id], [name]: next } }));
      },
      className: 'mt-1 block w-full min-h-11 rounded-md border border-[var(--fanous-color-outline)] bg-[var(--fanous-color-surface)] px-3 py-2 text-sm text-[var(--fanous-color-text-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fanous-color-focus-ring)]',
      'data-testid': `bulk-translate-${name}`,
    };
    return (
      <div key={name} className="min-w-0" data-testid={`bulk-translate-field-${name}`} data-state={state}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-xs font-medium text-[var(--fanous-color-text-secondary)]">{text[name]}</label>
          {state === 'queued'
            ? <span className={muted} data-testid="bulk-translate-queued">{text.stateQueued}</span>
            : value.trim() && source?.translation
              ? <span className="inline-flex items-center gap-1 rounded-full border border-[var(--fanous-color-divider)] px-2 py-0.5 text-xs text-[var(--fanous-color-text-secondary)]" data-testid="bulk-translate-label"><Languages className="h-3 w-3" aria-hidden="true" />{edited ? text.edited : text.machine}</span>
              : null}
        </div>
        {source && <p className={`mt-1 whitespace-pre-line break-words text-sm text-[var(--fanous-color-text-secondary)] ${name === 'description' ? 'max-h-24 overflow-auto' : ''}`} dir={run.from === 'ar' ? 'rtl' : 'ltr'} lang={run.from} data-testid={`bulk-translate-source-${name}`}>{source.source}</p>}
        {state !== 'queued' && source && (name === 'title' ? <input type="text" {...common} /> : <textarea rows={3} {...common} />)}
        {(note || long) && state !== 'queued' && (
          <p id={`${inputId}-note`} className={`mt-1 text-xs ${long ? 'text-[var(--fanous-color-error-text)]' : 'text-[var(--fanous-color-text-secondary)]'}`} data-testid="bulk-translate-note">
            {long ? fill(text.tooLong, { max: MAX[name] }) : note}
          </p>
        )}
      </div>
    );
  };

  const shown = showAll ? review : review.slice(0, SHOWN);
  const results = run && (
    <div className="space-y-4" data-testid="bulk-translate-run" data-status={run.status}>
      <ul className="flex flex-wrap gap-2 text-xs" role="status" data-testid="bulk-translate-counts">
        {([['ready', review.length - queued], ['queued', queued], ['failed', failed], ['skipped', skipped]] as const).filter(([, n]) => n > 0).map(([key, count]) => (
          <li key={key} className="rounded-full border border-[var(--fanous-color-outline)] px-2 py-0.5" data-testid={`bulk-translate-count-${key}`} data-count={count}>{fill(text[key], { count })}</li>
        ))}
      </ul>
      {queued > 0 && <p className={muted} data-testid="bulk-translate-queued-hint">{text.queuedHint}</p>}
      {errorNote}
      {(error || (run.status === 'failed' && failed > 0)) && <div className="flex flex-wrap gap-2">
        {error && <button type="button" className="b b-secondary b-sm" onClick={() => { setError(false); setAttempt((n) => n + 1); }} data-testid="bulk-translate-reload">{text.tryAgain}</button>}
        {run.status === 'failed' && failed > 0 && (
          <button type="button" className="b b-secondary b-sm" disabled={busy} onClick={() => void retry()} data-testid="bulk-translate-retry"><RotateCcw aria-hidden="true" />{text.retryFailed}</button>
        )}
      </div>}
      {review.length === 0 && <p className="text-sm" data-testid="bulk-translate-empty">{text.nothingLeft}</p>}
      <ol className="space-y-3" data-testid="bulk-translate-list">
        {shown.map(({ item, row, fields, usable }) => {
          const id = item.videoId;
          const waiting = !row && fields.every((f) => item[f] === 'queued');
          return (
            <li key={id} className="flex items-start gap-3 rounded-lg border border-[var(--fanous-color-divider)] p-3" data-testid="bulk-translate-row" data-id={id}>
              <input type="checkbox" className={`mt-0.5 ${tick}`} disabled={!usable.length} checked={usable.length > 0 && !excluded.has(id)}
                aria-label={fill(text.include, { title: nameOf(id) })}
                onChange={(e) => setExcluded((set) => { const next = new Set(set); if (e.target.checked) next.delete(id); else next.add(id); return next; })}
                data-testid="bulk-translate-include" />
              <div className="min-w-0 flex-1 space-y-3">
                {waiting && <p className="break-words text-sm"><bdi>{nameOf(id)}</bdi></p>}
                {fields.map((f) => field(id, f, item[f], row))}
              </div>
            </li>
          );
        })}
      </ol>
      {shown.length < review.length && <button type="button" className="b b-ghost b-sm" onClick={() => setShowAll(true)} data-testid="bulk-translate-show-all">{fill(text.showMore, { count: review.length })}</button>}
    </div>
  );

  return {
    body: <>{results || setup}{dialog}</>,
    /** Rendered at the end of the panel's footer, after its Cancel */
    actions: run ? (
      <>
        <button type="button" className="b b-secondary" onClick={() => { setEarlier(run); open(null); }} data-testid="bulk-translate-back">{text.back}</button>
        <button type="button" className="b b-primary" disabled={!toApply.length} onClick={apply} data-testid="bulk-translate-apply">{fill(text.apply, { count: toApply.length })}</button>
      </>
    ) : (
      <button type="button" className="b b-primary" disabled={busy || !eligibleIds.length} onClick={() => void start()} data-testid="bulk-translate-start">
        <Languages aria-hidden="true" />{busy ? text.starting : text.start}
      </button>
    ),
  };
}
