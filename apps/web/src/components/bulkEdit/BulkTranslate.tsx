/**
 * "Translate from the other language" in Studio's bulk edit, for one field in one language: every
 * selected video's Arabic title from its own English one, for example.
 *
 *   choices → a queued run on the server → editable machine translations in the field's preview
 *   → the bulk edit's own confirm, save, results and Undo
 *
 * The run goes on when the panel is closed; its id is kept per channel, field and language so the
 * review can be finished later. A translation the site cannot make yet is only ever "Queued": no
 * limit, budget or time is named here (the reason is on the job in the admin).
 */
'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Languages, RotateCcw } from 'lucide-react';
import {
  BULK_TRANSLATE_ROWS,
  fillTemplate,
  formatCountNoun,
  otherTitleLanguage,
  textByLanguage,
  type BulkTranslateField,
  type BulkTranslateRow,
  type BulkTranslateRun,
  type RenameSubject,
  type TitleLanguage,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { bulkTranslate } from '@/lib/api/bulk-translate';
import { bulkTranslateText } from '@/lib/bulk-translate-text';
import type { TranslatedTexts } from '@/lib/bulk-edit/form';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import type { BulkPanelVideo } from './BulkEditPanel';

const POLL_MS = 2000;
const POLL_MAX_MS = 30_000;
const radio = 'flex min-h-11 items-center gap-2 text-sm text-[var(--fanous-color-text-primary)]';
const dot = 'h-4 w-4 shrink-0 accent-[var(--fanous-color-primary)]';
const muted = 'text-xs text-[var(--fanous-color-text-secondary)]';
const storageKey = (channelId: string, field: BulkTranslateField, to: TitleLanguage) => `studio-bulk-translate:${channelId}:${field}:${to}`;

const stored = {
  get: (key: string) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key: string, id: string | null) => {
    try {
      if (id) localStorage.setItem(key, id);
      else localStorage.removeItem(key);
    } catch { /* private mode: the run just isn't offered again */ }
  },
};

/** One video in the preview. */
export interface TranslateCell {
  state: 'pending' | 'has_text' | 'no_source' | 'queued' | 'review';
  source: string;
  /** What the translation takes the place of ('' when the field is empty) */
  current: string;
  value: string;
  label: 'machine' | 'edited' | null;
  note: string;
  onChange: (value: string) => void;
}

export interface BulkTranslateEngine extends TranslatedTexts {
  field: BulkTranslateField;
  to: TitleLanguage;
  /** The choices, then the run's progress: shown in the field's column */
  controls: React.ReactNode;
  /** A run left unfinished on this channel */
  earlier: React.ReactNode;
  cell: (id: string) => TranslateCell;
  nameOf: (id: string) => string | undefined;
  /** These videos were saved */
  applied: (ids: readonly string[]) => void;
}

interface Options {
  field: BulkTranslateField;
  to: TitleLanguage;
  /** The panel is open and translation is offered */
  open: boolean;
  channelId: string;
  videos: BulkPanelVideo[];
  /** Videos left out of the preview: not translated */
  excluded: readonly string[];
  /** The unfinished run was opened: choose this field, language and way */
  onResume: () => void;
}

export function useBulkTranslate({ field, to, open, channelId, videos, excluded, onResume }: Options): BulkTranslateEngine {
  const { lang } = useLanguage();
  const ui: TitleLanguage = lang === 'ar' ? 'ar' : 'en';
  const text = bulkTranslateText(lang);
  const fill = (template: string, params: Record<string, string | number> = {}) => fillTemplate(lang, template, params);
  const { confirm, dialog } = useConfirm();
  const from = otherTitleLanguage(to);
  const key = storageKey(channelId, field, to);

  const [replace, setReplace] = useState(false);
  const [run, setRun] = useState<BulkTranslateRun | null>(null);
  const [earlier, setEarlier] = useState<BulkTranslateRun | null>(null);
  const [rows, setRows] = useState<Map<string, BulkTranslateRow>>(new Map());
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const operation = useRef('');
  /** The run whose texts and edits are held, so leaving the review and coming back keeps them */
  const held = useRef<string | null>(null);

  const show = useCallback((next: BulkTranslateRun | null) => {
    setRun(next);
    setError(false);
    if (!next || next.id === held.current) return;
    held.current = next.id;
    setRows(new Map());
    setEdits({});
  }, []);

  // Opening the panel starts from the choices, and offers the run left unfinished on this channel
  useEffect(() => {
    if (!open || !channelId) return;
    let gone = false;
    held.current = null;
    show(null);
    setEarlier(null);
    setReplace(false);
    operation.current = crypto.randomUUID();
    const id = stored.get(key);
    if (id) {
      void bulkTranslate({ action: 'status', channelId, jobId: id })
        .then(({ run: found }) => {
          if (gone) return;
          if (found && found.status !== 'cancelled') setEarlier(found);
          else stored.set(key, null);
        })
        .catch((e: Error) => { if (e.message === 'job_not_found') stored.set(key, null); });
    }
    return () => { gone = true; };
  }, [open, channelId, key, show]);

  const texts = useMemo(() => new Map(videos.map((v) => [v.id, field === 'title' ? textByLanguage(v.title, v.titleLocalized) : textByLanguage(v.description, v.descriptionLocalized)])), [videos, field]);
  const localState = (id: string): 'pending' | 'has_text' | 'no_source' => {
    const own = texts.get(id);
    if (!own?.[from].trim()) return 'no_source';
    return own[to].trim() && !replace ? 'has_text' : 'pending';
  };
  /** The videos it would be translated for, as the server decides it */
  const eligible = videos.map((v) => v.id).filter((id) => !excluded.includes(id) && localState(id) === 'pending');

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
    const { run: started } = await bulkTranslate({ action: 'start', channelId, operationId: operation.current, ids: eligible, from, fields: [field], replace });
    if (!started) throw new Error('no_run');
    operation.current = crypto.randomUUID();
    if (earlier && earlier.id !== started.id && earlier.status === 'working') void bulkTranslate({ action: 'cancel', channelId, jobId: earlier.id }).catch(() => undefined);
    setEarlier(null);
    stored.set(key, started.id);
    logger.info('[BulkTranslate] Started', { runId: started.id, videos: eligible.length, field, to, replace });
    show(started);
  });

  const discard = () => call(async () => {
    if (!earlier) return;
    if (earlier.status === 'working') await bulkTranslate({ action: 'cancel', channelId, jobId: earlier.id });
    stored.set(key, null);
    setEarlier(null);
  });

  const retry = () => call(async () => {
    if (!run) return;
    const failedIds = run.items.filter((i) => i[field] === 'failed').map((i) => i.videoId);
    const { run: again } = await bulkTranslate({ action: 'retry', channelId, jobId: run.id });
    if (!again) return;
    // Read again once they are translated
    setRows((r) => { const next = new Map(r); failedIds.forEach((id) => next.delete(id)); return next; });
    setRun(again);
  });

  // Progress: often while it moves, rarely while it waits
  const runId = open ? run?.id : undefined;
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

  // The texts, a page at a time, as soon as they are settled
  const missing = useMemo(() => (run?.items ?? [])
    .filter((i) => !rows.has(i.videoId) && (i[field] === 'ready' || i[field] === 'quran' || i[field] === 'failed'))
    .slice(0, BULK_TRANSLATE_ROWS).map((i) => i.videoId).join(','), [run, rows, field]);
  useEffect(() => {
    if (!runId || !missing) return;
    let gone = false;
    const ids = missing.split(',');
    bulkTranslate({ action: 'rows', channelId, jobId: runId, ids })
      .then(({ rows: read = [] }) => {
        if (gone) return;
        // One that is gone meanwhile has no texts; it is not asked for again
        const byId = new Map(read.map((r) => [r.videoId, r]));
        setRows((r) => { const next = new Map(r); ids.forEach((id) => next.set(id, byId.get(id) ?? { videoId: id, name: { en: '', ar: '' } })); return next; });
      })
      .catch((e) => {
        if (gone) return;
        setError(true);
        reportError(e, { shown: true, extra: { surface: 'bulk-translate-rows' } });
      });
    return () => { gone = true; };
  }, [runId, missing, channelId, attempt]);

  // ---- What can be applied -------------------------------------------------
  /** Filled or applied since: nothing left to do */
  const isDone = (id: string) => {
    const row = rows.get(id)?.[field];
    return !!row && (run?.replace ? !!row.translation && row.current.trim() === row.translation.trim() : !!row.current.trim());
  };
  const review = (run?.items ?? []).filter((i) => {
    const row = rows.get(i.videoId);
    return i[field] === 'queued' || ((i[field] === 'ready' || i[field] === 'quran' || i[field] === 'failed') && (!row || (!!row[field] && !isDone(i.videoId))));
  });
  const reviewed = new Map(review.map((i) => [i.videoId, i[field]!]));
  const count = (state: string) => review.filter((i) => i[field] === state).length;
  const [queued, failed, quran, ready] = [count('queued'), count('failed'), count('quran'), count('ready')];

  const translated = useMemo(() => {
    const out = new Map<string, string>();
    for (const [id, row] of rows) {
      const value = (edits[id] ?? row[field]?.translation ?? '').trim();
      if (value && reviewed.has(id) && reviewed.get(id) !== 'queued') out.set(id, value);
    }
    return out;
    // `reviewed` follows from run and rows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, edits, run, field]);

  const extra = useMemo<RenameSubject[]>(() => {
    const known = new Set(videos.map((v) => v.id));
    return review.filter((i) => !known.has(i.videoId) && rows.get(i.videoId)?.[field])
      .map((i) => ({ id: i.videoId, title: { [to]: rows.get(i.videoId)![field]!.current }, only: [to] }));
    // `review` follows from run and rows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos, rows, run, field, to]);

  const cell = (id: string): TranslateCell => {
    const onChange = (value: string) => setEdits((all) => ({ ...all, [id]: value }));
    const own = texts.get(id);
    const row = rows.get(id)?.[field];
    const state = reviewed.get(id);
    const base = { source: row?.source ?? own?.[from] ?? '', current: row?.current ?? own?.[to] ?? '', value: '', label: null, note: '', onChange };
    if (!state) return { ...base, state: run && localState(id) === 'pending' && isDone(id) ? 'has_text' : localState(id) };
    if (state === 'queued' || !row) return { ...base, state: 'queued' };
    const value = edits[id] ?? row.translation;
    return {
      ...base,
      state: 'review',
      value,
      label: value.trim() && row.translation ? (value === row.translation ? 'machine' : 'edited') : null,
      note: value.trim() && value !== row.translation ? '' : state === 'quran' ? text.stateQuran : state === 'failed' ? text.stateFailed : row.translation ? '' : text.stateStale,
    };
  };

  const applied = (ids: readonly string[]) => {
    if (!run) return;
    const saved = new Set(ids);
    // Everything of the run is saved: nothing to come back to
    if (review.every((i) => saved.has(i.videoId))) stored.set(key, null);
    // Read again next time: the videos' texts changed
    held.current = null;
  };

  const chooseReplace = async () => {
    const yes = await confirm({ title: text.replaceTitle, description: fill(text.replaceBody), confirmLabel: text.replaceConfirm, cancelLabel: text.replaceKeep, testId: 'bulk-translate-replace-confirm' });
    setReplace(yes);
  };

  const id = `bulk-translate-${field}-${to}`;
  const controls = (
    <div className="space-y-3" data-testid={id} data-status={run?.status ?? ''}>
      <p className={muted}>{text.translateHint[field][to]} {text.reviewHint}</p>
      {!run ? (
        <>
          <fieldset>
            <legend className="text-sm font-medium">{text.which}</legend>
            <label className={radio}>
              <input type="radio" name={`${id}-which`} checked={!replace} onChange={() => setReplace(false)} className={dot} data-testid={`${id}-only-empty`} />
              {text.onlyEmpty}
            </label>
            <label className={radio}>
              <input type="radio" name={`${id}-which`} checked={replace} onChange={() => void chooseReplace()} className={dot} data-testid={`${id}-replace`} />
              {text.replace}
            </label>
          </fieldset>
          <p className="text-sm font-medium" role="status" data-testid={`${id}-eligible`} data-count={eligible.length}>
            {eligible.length ? fill(text.eligible, { items: formatCountNoun(lang, eligible.length, field) }) : text.none}
          </p>
          <button type="button" className="b b-secondary" disabled={busy || !eligible.length} onClick={() => void start()} data-testid={`${id}-start`}>
            <Languages aria-hidden="true" />{busy ? text.starting : text.start}
          </button>
        </>
      ) : (
        <>
          <ul className="flex flex-wrap gap-2 text-xs" role="status" data-testid={`${id}-counts`}>
            {([['ready', ready], ['queued', queued], ['quran', quran], ['failed', failed]] as const).filter(([, n]) => n > 0).map(([name, n]) => (
              <li key={name} className="rounded-full border border-[var(--fanous-color-outline)] px-2 py-0.5" data-testid={`${id}-count-${name}`} data-count={n}>{fill(text[name], { count: n })}</li>
            ))}
          </ul>
          {queued > 0 && <p className={muted}>{text.queuedHint}</p>}
          <div className="flex flex-wrap gap-2">
            {error && <button type="button" className="b b-secondary b-sm" onClick={() => { setError(false); setAttempt((n) => n + 1); }} data-testid={`${id}-reload`}>{text.tryAgain}</button>}
            {run.status === 'failed' && failed > 0 && (
              <button type="button" className="b b-secondary b-sm" disabled={busy} onClick={() => void retry()} data-testid={`${id}-retry`}><RotateCcw aria-hidden="true" />{text.retryFailed}</button>
            )}
            <button type="button" className="b b-secondary b-sm" onClick={() => { setEarlier(run); show(null); }} data-testid={`${id}-again`}>{text.again}</button>
          </div>
        </>
      )}
      {error && <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]" data-testid={`${id}-error`}>{text.loadFailed}</p>}
      {dialog}
    </div>
  );

  return {
    field,
    to,
    texts: translated,
    onlyEmpty: !run?.replace,
    extra,
    controls,
    earlier: earlier && (
      <div className="space-y-2 rounded-lg border border-[var(--fanous-color-primary)] p-3" data-testid={`${id}-earlier`}>
        <p className="text-sm">{text.earlier[field][to]}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="b b-primary b-sm" disabled={busy} onClick={() => { show(earlier); setEarlier(null); onResume(); }} data-testid={`${id}-resume`}>{text.open}</button>
          <button type="button" className="b b-secondary b-sm" disabled={busy} onClick={() => void discard()} data-testid={`${id}-discard`}>{text.discard}</button>
        </div>
      </div>
    ),
    cell,
    nameOf: (videoId) => { const name = rows.get(videoId)?.name; return name?.[ui] || name?.en || name?.ar || undefined; },
    applied,
  };
}
