'use client';

/**
 * Answers several rows at once on Videos in review and on AI moderation: a box on each row, "Select all on this page",
 * and the lists' own bar with "All flags wrong" and "All flags right". Only flags without an answer get one, and Undo
 * takes back exactly those. The table is rendered by the server, so its boxes read the selection from here.
 */
import { createContext, useContext, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { ReviewAnswerCounts, ReviewFlagAnswer } from '@al-ummah/shared-types';
import { answerAiSignals } from '@/lib/api/admin';
import { answerReviews } from '@/lib/api/review';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { BulkBar } from '@/components/list/BulkBar';
import { useListKeyboard } from '@/components/list/useListKeyboard';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { smallButtonClass } from '@/components/content/parts';
import { ErrorAlert, linkClass } from '@/components/ui';
import { AdminClientError } from '@/lib/list/api-client';
import { logger } from '@/lib/logger-client';

export type BulkKind = 'review' | 'ai';
interface Done {
  /** How many flags were answered */
  flags: number;
  /** The rows they are on, and for a review its own flags: what Undo sends back */
  rows: string[];
  findings: string[];
  answers: Record<string, ReviewAnswerCounts>;
  skipped: ReadonlyArray<{ id: string; reason: string }>;
}

async function send(kind: BulkKind, rows: string[], answer: ReviewFlagAnswer | null, findings?: string[]): Promise<Done> {
  if (kind === 'ai') {
    const r = await answerAiSignals(rows, answer && (answer === 'right' ? 'agree' : 'disagree'));
    if (!r.ok) throw new AdminClientError(r.error, r.status);
    const done = r.data.signals.map((s) => s.id);
    // What is in neither list had an answer before
    const told = new Set([...done, ...r.data.skipped.map((s) => s.id)]);
    return { flags: done.length, rows: done, findings: [], answers: {}, skipped: [...r.data.skipped, ...rows.filter((id) => !told.has(id)).map((id) => ({ id, reason: 'answered' }))] };
  }
  const r = await answerReviews(rows, answer, findings);
  if (!r.ok) throw new AdminClientError(r.error, r.status);
  const given = r.data.reviews;
  return {
    flags: given.reduce((n, x) => n + x.findings.length, 0),
    rows: given.map((x) => x.id),
    findings: given.flatMap((x) => x.findings),
    answers: Object.fromEntries(given.map((x) => [x.id, x.answers])),
    skipped: r.data.skipped,
  };
}

interface Selection {
  ids: readonly string[];
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  toggleAll: () => void;
  answers: Record<string, ReviewAnswerCounts>;
}
const SelectionContext = createContext<Selection | null>(null);

const boxClass = 'h-6 w-6 md:h-4 md:w-4';

export function RowBox({ id, label }: { id: string; label: string }) {
  const { t } = useLanguage();
  const s = useContext(SelectionContext);
  if (!s?.ids.includes(id)) return null;
  return <input type="checkbox" className={`${boxClass} mt-1`} checked={s.selected.has(id)} onChange={() => s.toggle(id)} aria-label={t('bulkAnswers.selectRow', { title: label })} data-row-box="" data-testid="bulk-row" />;
}

/**
 * `named`: with its text beside it, for a phone. The table's head is only out of sight there, so its own box is taken
 * out: a keyboard or a screen reader would find the same box twice, once with nothing to see.
 */
export function AllBox({ named = false }: { named?: boolean }) {
  const { t } = useLanguage();
  const s = useContext(SelectionContext);
  if (!s) return null;
  const all = s.ids.length > 0 && s.selected.size === s.ids.length;
  const box = (
    <input
      type="checkbox"
      className={named ? boxClass : `${boxClass} max-md:hidden`}
      checked={all}
      ref={(el) => {
        if (el) el.indeterminate = !all && s.selected.size > 0;
      }}
      onChange={s.toggleAll}
      aria-label={named ? undefined : t('bulkAnswers.selectAll')}
      data-testid={named ? 'bulk-all-named' : 'bulk-all'}
    />
  );
  return named ? <label className="mb-3 flex min-h-11 w-fit items-center gap-3 text-fg md:hidden">{box}{t('bulkAnswers.selectAll')}</label> : box;
}

/** How a review's flags stand after they were answered here: the list itself does not say. */
export function RowAnswers({ id }: { id: string }) {
  const { t } = useLanguage();
  const counts = useContext(SelectionContext)?.answers[id];
  if (!counts) return null;
  return <p className="text-xs font-medium text-fg" data-testid="bulk-row-answers">{t('review.answer.count', { right: counts.right, wrong: counts.wrong, open: counts.open })}</p>;
}

const REASONS = ['child_safety', 'changes_item', 'not_flagged', 'not_found', 'senior_only', 'nothing_open', 'answered'];

export function BulkAnswers({ kind, ids, children }: { kind: BulkKind; /** The rows of this page that can be answered */ ids: readonly string[]; children: React.ReactNode }) {
  const { t } = useLanguage();
  const router = useRouter();
  const { run } = useUndoableAction();
  const list = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<ReviewFlagAnswer | null>(null);
  const [failed, setFailed] = useState<'failed' | 'notYet' | null>(null);
  const [left, setLeft] = useState<Done['skipped']>([]);
  const [answers, setAnswers] = useState<Record<string, ReviewAnswerCounts>>({});

  const value = useMemo<Selection>(() => {
    const selected = new Set(ids.filter((id) => picked.has(id)));
    return {
      ids,
      selected,
      answers,
      toggle: (id) => {
        setFailed(null);
        setPicked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set(s).add(id)));
      },
      toggleAll: () => {
        setFailed(null);
        setPicked(selected.size === ids.length ? new Set() : new Set(ids));
      },
    };
  }, [ids, picked, answers]);
  const { selected } = value;
  useListKeyboard({ rowIds: ids, containerRef: list, onToggle: value.toggle, enabled: ids.length > 0 });

  const take = (done: Done) => {
    setAnswers((a) => ({ ...a, ...done.answers }));
    router.refresh();
    return done;
  };

  const answer = async (given: ReviewFlagAnswer) => {
    setBusy(given);
    setFailed(null);
    setLeft([]);
    const leftOut = (n: number) => (n ? ` ${t('bulkAnswers.leftOut', { count: n })}` : '');
    try {
      const rows = [...selected];
      const done = await send(kind, rows, given);
      take(done);
      setLeft(done.skipped);
      setPicked(new Set());
      if (done.flags) {
        await run({
          action: async () => done,
          undo: async () => take(await send(kind, done.rows, null, kind === 'review' ? done.findings : undefined)),
          message: t(given === 'wrong' ? 'bulkAnswers.wrongDone' : 'bulkAnswers.rightDone', { count: done.flags }) + leftOut(done.skipped.length),
          undoneMessage: t('review.answer.allWrongUndone'),
        });
      }
    } catch (error) {
      const status = error instanceof AdminClientError ? error.status : 0;
      logger.warn('[bulk-answers] Not saved', { kind, status });
      setFailed(status === 404 || status === 405 ? 'notYet' : 'failed');
    } finally {
      setBusy(null);
    }
  };

  const why = REASONS.concat('other').flatMap((reason) => {
    const count = left.filter((s) => (REASONS.includes(s.reason) ? s.reason : 'other') === reason).length;
    return count ? [{ reason, count }] : [];
  });

  return (
    <SelectionContext.Provider value={value}>
      {ids.length > 0 && <AllBox named />}
      {left.length > 0 && (
        <div role="status" className="mb-3 space-y-1 rounded border border-border bg-surface-2 p-3 text-sm text-fg" data-help-exempt="what the last press left out, in whole sentences" data-testid="bulk-left-out">
          <p className="font-medium">{t('bulkAnswers.leftOut', { count: left.length })}</p>
          <ul className="space-y-1">{why.map(({ reason, count }) => <li key={reason} data-reason={reason}>{t(`bulkAnswers.why.${reason}` as MessageKey, { count })}</li>)}</ul>
          <button type="button" onClick={() => setLeft([])} className={`${linkClass} min-h-11 sm:min-h-0`} data-testid="bulk-left-out-close">{t('bulkAnswers.close')}</button>
        </div>
      )}
      <div ref={list}>{children}</div>
      {ids.length > 0 && (
        <BulkBar
          count={selected.size}
          label={t('bulkAnswers.label')}
          selectedText={t('bulkAnswers.selected', { count: selected.size })}
          onClear={() => { setPicked(new Set()); setFailed(null); }}
          testId="bulk-answers"
          countTestId="bulk-answers-count"
          extra={
            <>
              {failed && <ErrorAlert testId="bulk-answers-failed">{t(`bulkAnswers.${failed}`)}</ErrorAlert>}
              <p className="text-sm text-fg-muted">{t(`bulkAnswers.hint.${kind}`)}</p>
            </>
          }
        >
          {(['wrong', 'right'] as const).map((v) => (
            <button key={v} type="button" className={`${smallButtonClass} max-md:min-h-11`} disabled={busy !== null} aria-busy={busy === v || undefined} onClick={() => void answer(v)} data-testid={`bulk-${v}`}>
              {busy === v ? t('review.answer.saving') : t(`bulkAnswers.${v}`)}
            </button>
          ))}
        </BulkBar>
      )}
    </SelectionContext.Provider>
  );
}
