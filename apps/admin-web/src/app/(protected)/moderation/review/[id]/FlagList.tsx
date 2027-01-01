'use client';

/**
 * Everything the check found, each with what it is about and the reviewer's answer, then what it missed. Answers are
 * taken in every state of a review: they correct the check and change nothing on the video.
 */
import { useMemo, useState } from 'react';
import { isCheckJudgement, type ReviewFlagAnswer } from '@al-ummah/shared-types';
import { answerFlags, type ReviewDetailView, type ReviewFindingView } from '@/lib/api/review';
import { sortFlags } from '@/lib/review-flags';
import { useLanguage } from '@/i18n/I18nProvider';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { AdminClientError } from '@/lib/list/api-client';
import { ErrorAlert, cardClass, secondaryButtonClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { logger } from '@/lib/logger-client';
import { FlagCard } from './FlagCard';
import { MissedFlags } from './MissedFlags';

/** Shown at first: a check of a long video can find a hundred frames. */
const FIRST = 12;

interface Props {
  detail: ReviewDetailView;
  decisive: ReadonlySet<string>;
  poster: string | null;
  pictureHosts: readonly string[];
  revealed: ReadonlySet<string>;
  onReveal: (flag: ReviewFindingView) => void;
  onPlay?: ((ms: number) => void) | undefined;
  position?: (() => number | null) | undefined;
  childSafetyHref: string | null;
  /** A link from the reasons may name one further down */
  all: boolean;
  onShowAll: () => void;
}

type Given = NonNullable<ReviewFindingView['answer']>;

export function FlagList({ detail, decisive, poster, pictureHosts, revealed, onReveal, onPlay, position, childSafetyHref, all, onShowAll }: Props) {
  const { t } = useLanguage();
  const { run } = useUndoableAction();
  const { review, findings } = detail;
  // An older admin-api takes no answers: then nothing here asks for one
  const answers = detail.answers !== undefined;
  const flags = useMemo(() => sortFlags(findings, decisive), [findings, decisive]);
  /** Answers given here since the page was read */
  const [given, setGiven] = useState<Record<string, Given | null>>({});
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [allFailed, setAllFailed] = useState(false);
  const answerOf = (f: ReviewFindingView): Given | null => (f.id in given ? given[f.id]! : (f.answer ?? null));
  const judged = flags.filter(isCheckJudgement);
  const open = judged.filter((f) => !answerOf(f));
  const count = (value: ReviewFlagAnswer) => judged.filter((f) => answerOf(f)?.answer === value).length;

  const record = (list: ReadonlyArray<{ id: string; answer: ReviewFlagAnswer | null }>, reason: string | null = null) =>
    setGiven((g) => ({ ...g, ...Object.fromEntries(list.map((x) => [x.id, x.answer && { answer: x.answer, reason, answered_at: new Date().toISOString(), answered_by_me: true, answered_by_name: null, answered_by_name_en: null, answered_by_name_ar: null }])) }));

  const without = (ids: ReadonlySet<string>, id: string) => new Set([...ids].filter((x) => x !== id));

  const answerOne = async (flag: ReviewFindingView, answer: ReviewFlagAnswer | null, reason?: string) => {
    setBusy((s) => new Set(s).add(flag.id));
    setFailed((s) => without(s, flag.id));
    const r = await answerFlags(review.id, [flag.id], answer, reason);
    setBusy((s) => without(s, flag.id));
    if (r.ok) return record([{ id: flag.id, answer }], reason || null);
    logger.warn('[review] Answer not saved', { reviewId: review.id, status: r.status });
    setFailed((s) => new Set(s).add(flag.id));
  };

  const answerMany = async (which: string[] | 'all', answer: ReviewFlagAnswer | null) => {
    const r = await answerFlags(review.id, which, answer);
    if (!r.ok) throw new AdminClientError(r.error, r.status);
    record(r.data.findings);
    return r.data.findings;
  };

  const allWrong = async () => {
    setAllFailed(false);
    setBusy(new Set(open.map((f) => f.id)));
    try {
      await run({
        action: () => answerMany('all', 'wrong'),
        undo: (done) => answerMany(done.map((f) => f.id), null),
        message: (done) => t('review.answer.allWrongDone', { count: done.length }),
        undoneMessage: t('review.answer.allWrongUndone'),
      });
    } catch (error) {
      logger.warn('[review] Answers not saved', { reviewId: review.id, status: error instanceof AdminClientError ? error.status : 0 });
      setAllFailed(true);
    } finally {
      setBusy(new Set());
    }
  };

  // Null before they were counted; a check of words alone looks at none
  const skipped = review.frames_skipped ?? 0;
  const seen = (review.frames_checked ?? 0) + skipped;
  const unfinished = review.hold_cause === 'check_failed' || review.hold_cause === 'budget';
  const none = !review.checked_at && !unfinished ? 'review.flags.notYet' : unfinished ? 'review.noFindings' : 'review.flags.none';

  return (
    <HelpCard help="moderation.review-flags" className={`${cardClass} space-y-4`} data-testid="review-flags">
      <h2 className="font-semibold text-fg">{t('review.flags.title')}</h2>
      {flags.length === 0 && <p className="text-fg-muted" data-testid="review-flags-none">{t(none)}</p>}
      {seen > 0 && (
        <p className="text-sm text-fg-muted" data-testid="review-frames">
          {t(skipped ? 'review.flags.framesSkipped' : 'review.flags.frames', { count: review.frames_checked ?? 0, skipped })}
        </p>
      )}
      {judged.length > 0 && answers && (
          <div className="max-w-prose space-y-1 text-sm">
            <p className="text-fg">{t('review.answer.intro')}</p>
            <p className="text-fg-muted" role="status" data-testid="review-answers-count" data-open={open.length}>{t('review.answer.count', { right: count('right'), wrong: count('wrong'), open: open.length })}</p>
          </div>
      )}
      {answers && (
        <MissedFlags reviewId={review.id} missed={detail.missed ?? []} clean={review.route === 'approve' ? detail.clean : undefined} position={position} onPlay={onPlay} childSafetyHref={childSafetyHref}>
          {open.length > 1 && <button type="button" disabled={busy.size > 0} onClick={() => void allWrong()} className={secondaryButtonClass} data-testid="review-all-wrong">{t(open.length === judged.length ? 'review.answer.allWrong' : 'review.answer.restWrong')}</button>}
        </MissedFlags>
      )}
      {allFailed && <ErrorAlert testId="review-all-wrong-failed">{t('review.answer.failed')}</ErrorAlert>}
      {flags.length > 0 && (
        <ul className="space-y-4">
          {(all ? flags : flags.slice(0, FIRST)).map((f) => (
            <FlagCard
              key={f.id}
              flag={f}
              reviewId={review.id}
              held={decisive.has(f.id) ? t(review.status === 'shadow' && !(review.subject_type === 'post' && review.mode !== 'shadow') ? 'review.flags.wouldHold' : 'review.flags.held') : null}
              poster={poster}
              pictureHosts={pictureHosts}
              pictureFiles={detail.pictureFiles}
              shown={revealed.has(f.media_key ?? f.id)}
              onReveal={() => onReveal(f)}
              onPlay={onPlay}
              written={detail.subject}
              answer={answers ? { answer: answerOf(f), earlier: f.earlier_answer, busy: busy.has(f.id), failed: failed.has(f.id), onAnswer: (answer, reason) => void answerOne(f, answer, reason) } : undefined}
            />
          ))}
        </ul>
      )}
      {!all && flags.length > FIRST && <button type="button" onClick={onShowAll} className={secondaryButtonClass} data-testid="review-flags-more">{t('review.flags.more', { count: flags.length - FIRST })}</button>}
    </HelpCard>
  );
}
