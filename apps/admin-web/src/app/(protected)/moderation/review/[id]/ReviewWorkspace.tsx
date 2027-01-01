'use client';

/**
 * The review screen (docs/specs/VIDEO-REVIEW.md §7). Keyboard first: N jumps to the next flag;
 * every flag is a button that seeks the player. Possible NSFW is blurred by default and shown one
 * item at a time with a button (never hover); every reveal is audited. Arabic text is dir="auto".
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { formatNumber, REVIEW_REASON_CODES } from '@al-ummah/shared-types';
import { audioTrackLanguageName } from '@/lib/audio-track-line';
import { VideoPlayer } from '../../../videos/[id]/VideoPlayer';
import { claimReview, decideReview, revealReviewItem, type ReviewDetailView, type ReviewFindingView } from '@/lib/api/review';
import { heldByAnother, personIn, reviewName, type ReviewConflict } from '@/lib/review-names';
import { ReviewHolder } from '@/components/ReviewHolder';
import { fillNodes } from '@/components/audit/fill';
import { ReturnLink } from '@/components/ReturnLink';
import { LocalTime } from '@/components/LocalTime';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { findingCategoryLabel, findingSourceLabel } from '@/lib/review-labels';
import { playFrom } from '@/lib/player-seek';
import { decisiveFlags, flagTime, sortFlags } from '@/lib/review-flags';
import { ErrorAlert, cardClass, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { Select } from '@/components/select/Select';
import { Sep } from '@/components/Sep';

import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { CheckAgain } from '../CheckAgain';
import { DecidedSummary, DecisionsList, RecordedOnly } from './Decisions';
import { clock, flagAnchor } from './FlagCard';
import { FlagList } from './FlagList';
import { PostSubject } from './PostSubject';
/** A claim lasts 3 minutes (admin-api CLAIM_MINUTES) */
const CLAIM_RENEW_MS = 60_000;
const SPEEDS = [1, 1.5, 2, 3];
/** Named under "Why"; the rest are in the list of what the check found. */
const REASONS = 12;

interface Props {
  detail: ReviewDetailView;
  media: { playUrl: string | null; videoUrl: string | null; sources?: ReadonlyArray<{ src: string }>; poster: string | null; processing?: boolean };
  /** Our own picture and media hosts: a stored picture address on any other is never requested */
  pictureHosts?: readonly string[];
  /** Super admins: where a child safety case is opened */
  childSafetyHref?: string | null;
  /** Admins: run the check again when it stopped or failed */
  canCheckAgain?: boolean;
}

/** Beside a long list the decision stays in view. It scrolls in itself only in a low window: a card that scrolls would cut off its open list of reasons. Around the card: a card with help is placed for its button. */
const STAYS = 'lg:sticky lg:top-[calc(var(--app-header-height,4rem)+1rem)] lg:[@media(max-height:40rem)]:max-h-[calc(100dvh-var(--app-header-height,4rem)-2rem)] lg:[@media(max-height:40rem)]:overflow-y-auto';

const NO_HOSTS: readonly string[] = [];

export function ReviewWorkspace({ detail, media, pictureHosts = NO_HOSTS, childSafetyHref = null, canCheckAgain }: Props) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const { review, findings, subject } = detail;
  const trackLanguage = subject?.track ? audioTrackLanguageName(subject.track.language, subject.track.label, locale) : null;
  const playerBox = useRef<HTMLDivElement>(null);
  const [speed, setSpeed] = useState(1);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [playerShown, setPlayerShown] = useState(!review.nsfw);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [conflict, setConflict] = useState<ReviewConflict | null>(null);
  const title = reviewName(review, 'title', locale) ?? (subject?.title || review.subject_id);

  const timed = useMemo(() => findings.filter((f) => f.at_ms !== null).sort((a, b) => (a.at_ms ?? 0) - (b.at_ms ?? 0)), [findings]);
  const decisive = useMemo(() => decisiveFlags(review, findings), [review, findings]);
  const reasons = useMemo(() => sortFlags(findings, decisive), [findings, decisive]);
  const [allFlags, setAllFlags] = useState(false);
  /** Where to start once a blurred player is shown */
  const waiting = useRef<number | null>(null);

  const video = () => playerBox.current?.querySelector<HTMLMediaElement>('video, audio') ?? null;
  const seek = useCallback((ms: number) => {
    const el = playerBox.current?.querySelector<HTMLMediaElement>('video, audio');
    document.getElementById('review-player')?.scrollIntoView({ block: 'nearest' });
    if (!el) {
      waiting.current = ms;
      return;
    }
    playFrom(el, ms);
  }, []);
  const isPost = review.subject_type === 'post';
  const plays = !isPost && review.subject_type !== 'image' && (review.subject_type === 'audio_track' || !!(media.playUrl || media.videoUrl || media.sources?.length));
  const position = () => {
    const el = video();
    return el && el.readyState >= 1 ? Math.round(el.currentTime * 1000) : null;
  };

  useEffect(() => {
    const el = video();
    if (el) el.playbackRate = speed;
  }, [speed, playerShown]);

  useEffect(() => {
    if (!playerShown || waiting.current === null) return;
    seek(waiting.current);
    waiting.current = null;
  }, [playerShown, seek]);

  // N: the next flag after the current time
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'n' && e.key !== 'N') return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
      const now = (playerBox.current?.querySelector<HTMLMediaElement>('video, audio')?.currentTime ?? 0) * 1000;
      const starts = timed.map((f) => flagTime(f)?.play ?? 0);
      const next = starts.find((ms) => ms > now + 500) ?? starts[0];
      if (next !== undefined) seek(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [timed, seek]);

  /**
   * Reveal after admin-api answers: a review with a minor flagged needs a fresh sign-in (step-up),
   * which toResult sends the browser through; a refusal (401/403) leaves the item blurred. Other
   * failures still reveal (logged: the audit row was not written).
   */
  const revealAfterAudit = async (target: string, show: () => void) => {
    const r = await revealReviewItem(review.id, target);
    if (!r.ok) {
      logger.warn('[review] Reveal not audited', { reviewId: review.id, status: r.status });
      if (r.status === 401 || r.status === 403) {
        setMessage({ kind: 'error', text: r.error || t('review.failed') });
        return;
      }
    }
    show();
  };

  const reveal = (f: ReviewFindingView) => revealAfterAudit(`frame@${f.at_ms ?? 'thumb'}`, () => setRevealed((s) => new Set(s).add(f.media_key ?? f.id)));

  /** Someone else has it, or it was decided or changed: say so and show the review as it is now. */
  const refused = useCallback((why: ReviewConflict) => {
    setMessage(null);
    setConflict(why);
    router.refresh();
  }, [router]);

  const claim = async () => {
    setBusy(true);
    setMessage(null);
    setConflict(null);
    const r = await claimReview(review.id);
    setBusy(false);
    if (r.ok) return router.refresh();
    if ('conflict' in r) return refused(r.conflict);
    logger.warn('[review] Claim failed', { reviewId: review.id, status: r.status });
    setMessage({ kind: 'error', text: t('review.claimFailed') });
  };

  const decide = async (decision: 'approve' | 'reject' | 'escalate' | 'undo') => {
    setBusy(true);
    setMessage(null);
    setConflict(null);
    const r = await decideReview(review.id, decision, decision === 'reject' ? reason : undefined, note.trim() || undefined, locale === 'ar' ? 'ar' : 'en', review.version);
    setBusy(false);
    if (!r.ok && 'conflict' in r) return refused(r.conflict);
    if (!r.ok) {
      logger.warn('[review] Decision failed', { reviewId: review.id, decision, status: r.status });
      setMessage({ kind: 'error', text: r.error || t('review.failed') });
      return;
    }
    setMessage({ kind: 'ok', text: t('review.decided', { decision: t(`review.${decision === 'undo' ? 'undo' : decision}`) }) });
    router.refresh();
  };

  /** An edit replaced the version this review is about: nobody decides on it, whatever the row still says */
  const edited = conflict?.code === 'edited_since' ? conflict : isPost && review.status === 'shadow' && review.mode !== 'shadow' ? { waits: false } : null;
  const open = !edited && ['in_review', 'appealed', 'post_review', 'checking'].includes(review.status);
  // The button that was pressed is gone
  const editedNotice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (conflict?.code === 'edited_since') editedNotice.current?.focus();
  }, [conflict]);
  const mine = open && !!review.assigned_to_me;
  const holder = !open ? null : heldByAnother(review, locale) ?? (conflict?.code === 'claimed' && conflict.until ? { name: personIn(conflict.by, locale), until: conflict.until } : null);
  const heldUntil = holder?.until;

  // The reviewer's own claim lasts while the page is in front of them
  useEffect(() => {
    if (!mine) return;
    const renew = async () => {
      if (document.visibilityState !== 'visible') return;
      const r = await claimReview(review.id);
      if (r.ok) return;
      if ('conflict' in r) refused(r.conflict);
      else logger.warn('[review] Claim not renewed', { reviewId: review.id, status: r.status });
    };
    const timer = window.setInterval(() => void renew(), CLAIM_RENEW_MS);
    document.addEventListener('visibilitychange', renew);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', renew);
    };
  }, [mine, review.id, refused]);

  // When another reviewer's claim runs out: is it free, or did they renew it?
  useEffect(() => {
    if (!heldUntil) return;
    const timer = window.setTimeout(() => {
      setConflict(null);
      router.refresh();
    }, Math.max(1000, new Date(heldUntil).getTime() - Date.now() + 1000));
    return () => window.clearTimeout(timer);
  }, [heldUntil, router]);

  const alreadyText = (why: Extract<ReviewConflict, { code: 'already_decided' }>) => {
    if (why.decision !== 'approve' && why.decision !== 'reject') return t('review.already.changed');
    const name = personIn(why.by, locale);
    return name && why.at ? fillNodes(t(`review.already.${why.decision}`), { name, time: <LocalTime value={why.at} withTime /> }) : t(`review.already.${why.decision}NoName`);
  };

  const canUndo = !!review.decided_at && !!review.undo_until && new Date(review.undo_until).getTime() > Date.now();

  const flagButton = (f: ReviewFindingView) => {
    const time = clock(f.at_ms ?? 0, locale);
    return (
      <button type="button" onClick={() => seek(flagTime(f)?.play ?? 0)} className="rounded text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-focus" aria-label={t('review.jumpTo', { time })}>
        {time}
      </button>
    );
  };

  const reasonsTitle = decisive.size === 0 && review.hold_cause !== 'appeal' ? 'review.flags.title' : review.status === 'shadow' && !edited ? 'review.wouldHoldTitle' : 'review.reasons';

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3 lg:grid-rows-[auto_1fr]">
      <div className="min-w-0 lg:col-span-2">
        {isPost ? (
          <PostSubject
            reviewId={review.id}
            title={title}
            subject={subject}
            sensitive={!!review.nsfw}
            findings={findings}
            pictureHosts={pictureHosts}
            pictureFiles={detail.pictureFiles}
            revealed={revealed}
            onReveal={(url, number) => void revealAfterAudit(`picture@${number}`, () => setRevealed((s) => new Set(s).add(url)))}
          />
        ) : <HelpCard help="moderation.review-player" id="review-player" className={`${cardClass} scroll-mt-24`} data-testid="review-player">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="own-dir text-xl font-bold text-fg" dir="auto">{title}</h1>
              {review.subject_type === 'audio_track' && subject?.track && (
                <p className="mt-1 text-sm text-fg-muted" data-testid="review-audio-track">
                  <Tip help="moderation.review-audio-track" className="me-2 rounded border border-border px-1.5 py-0.5 text-xs font-medium text-fg">{t('review.audioTrack')}</Tip>
                  <bdi dir="auto" lang={subject.track.language}>{subject.track.label}</bdi>
                  <Sep />
                  {trackLanguage && <>{trackLanguage}<Sep /></>}
                  {translateDynamic(t, 'review.audioKind', subject.track.kind)}
                </p>
              )}
              {review.subject_type === 'livestream' && (
                <p className="mt-1 text-sm text-fg-muted" data-testid="review-live-recording">
                  <Tip help="moderation.review-live-recording" className="me-2 rounded border border-border px-1.5 py-0.5 text-xs font-medium text-fg">{t('review.liveRecording')}</Tip>
                  {t('review.liveRecordingHint')}
                </p>
              )}
            </div>
            <div className="flex items-center gap-1" role="group" aria-label={t('review.speed')}>
              {SPEEDS.map((s) => (
                <button key={s} type="button" aria-pressed={speed === s} onClick={() => setSpeed(s)} className={`rounded border px-2 py-1 text-sm ${speed === s ? 'border-accent bg-accent text-on-accent' : 'border-border text-fg'}`} data-testid={`review-speed-${s}`}>
                  {formatNumber(locale, s)}×
                </button>
              ))}
            </div>
          </div>
          {review.subject_type === 'audio_track' ? (
            <div ref={playerBox} className="space-y-2">
              <audio controls preload="metadata" src={`/api/review-audio/${encodeURIComponent(review.id)}`} className="w-full" aria-label={t('review.audioPlayer', { label: subject?.track?.label ?? '' })} data-testid="review-audio-player" />
              <p className="text-sm text-fg-muted">{t('review.audioTrackHint')}</p>
            </div>
          ) : playerShown ? (
            <div ref={playerBox}>
              <VideoPlayer playUrl={media.playUrl} videoUrl={media.videoUrl} sources={media.sources} poster={null} title={title} processing={media.processing} />
            </div>
          ) : (
            <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded bg-bg" data-testid="review-player-blurred">
              <p className="text-fg-muted">{t('review.blurred')}</p>
              <button type="button" className={secondaryButtonClass} onClick={() => { void revealAfterAudit('player', () => setPlayerShown(true)); }}>{t('review.reveal')}</button>
            </div>
          )}
          {timed.length > 0 && (
            <p className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-muted" data-testid="review-markers">
              <span>{t('review.nextFlag')}:</span>
              {timed.slice(0, 40).map((f) => (
                <span key={f.id} data-category={f.category}>{flagButton(f)}</span>
              ))}
            </p>
          )}
        </HelpCard>}
      </div>

      <aside className="min-w-0 space-y-6 lg:col-start-3 lg:row-span-2 lg:row-start-1">
        {(findings.length > 0 || !!review.hold_cause || !!review.appeal_message) && <HelpCard help="moderation.review-reasons" className={cardClass} data-testid="review-reasons">
          <h2 className="mb-2 font-semibold text-fg">{t(reasonsTitle)}</h2>
          {findings.length === 0 ? (
            <p className="text-sm text-fg-muted">{t(review.hold_cause === 'check_failed' || review.hold_cause === 'budget' ? 'review.noFindings' : 'review.flags.none')}</p>
          ) : (
            <ul className="space-y-2 text-sm text-fg">
              {reasons.slice(0, REASONS).map((f) => (
                <li key={f.id} className={decisive.has(f.id) ? 'font-semibold' : ''} data-testid="review-reason">
                  <a href={`#${flagAnchor(f.id)}`} className={`${linkClass} inline-block py-1`} data-testid="review-reason-link">
                    {findingCategoryLabel(t, f.category)}
                    <span className="block text-xs font-normal text-fg-muted">{findingSourceLabel(t, f.source)}{f.at_ms !== null && <><Sep />{clock(f.at_ms, locale)}</>}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          {findings.length > REASONS && <a href="#review-flags" onClick={() => setAllFlags(true)} className={`${linkClass} mt-2 inline-block py-1 text-sm`}>{t('review.flags.more', { count: findings.length - REASONS })}</a>}
          {review.appeal_message && (
            <div className="mt-4">
              <h3 className="text-sm font-semibold text-fg">{t('review.appealMessage')}</h3>
              <p dir="auto" className="whitespace-pre-wrap text-sm text-fg">{review.appeal_message}</p>
            </div>
          )}
        </HelpCard>}

        <div className={STAYS}>
        <HelpCard help="moderation.review-decision" className={`${cardClass} space-y-3`} data-testid="review-decision">
          <h2 className="font-semibold text-fg">{t('review.decisionTitle')}</h2>
          {message && (message.kind === 'error' ? <ErrorAlert testId="review-decision-error">{message.text}</ErrorAlert> : <p role="status" className="text-sm text-fg">{message.text}</p>)}
          {conflict?.code === 'already_decided' && <ErrorAlert testId="review-already-decided">{alreadyText(conflict)}</ErrorAlert>}
          {holder && <p role="status" className="rounded border border-border bg-surface-2 p-3 text-sm text-fg" data-help-exempt="a whole sentence inside the card, which has its own help" data-testid="review-held"><ReviewHolder t={t} name={holder.name} until={holder.until} /></p>}
          {mine && <p role="status" className="text-sm text-fg-muted" data-testid="review-mine">{t('review.heldByMe')}</p>}
          {edited ? (
            <div ref={editedNotice} tabIndex={-1} role="status" className="space-y-2 rounded border border-border bg-surface-2 p-3 text-sm text-fg" data-help-exempt="whole sentences inside the card, which has its own help" data-testid="review-edited">
              <p>{t(edited.waits ? 'review.edited.waits' : 'review.edited.nothingWaits')}</p>
              <ReturnLink list="/moderation/review" className={`${linkClass} inline-block py-1`} data-testid="review-edited-queue">{t('review.edited.toQueue')}</ReturnLink>
            </div>
          ) : review.status === 'shadow' ? <RecordedOnly review={review} /> : <DecidedSummary review={review} />}
          {open && (
            <>
              <label className="block text-sm text-fg" htmlFor="review-reason">{t('review.reason')}</label>
              <Select id="review-reason" value={reason} onChange={(e) => setReason(e.target.value)} className={`${fieldClass} w-full`}>
                <option value="">{t('review.chooseReason')}</option>
                {Object.keys(REVIEW_REASON_CODES).map((code) => <option key={code} value={code}>{translateDynamic(t, 'review.reasonCodes', code)}</option>)}
              </Select>
              <label className="block text-sm text-fg" htmlFor="review-note">{t('review.note')}</label>
              <textarea id="review-note" dir="auto" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} className={`${fieldClass} w-full`} />
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy || !!holder} onClick={() => void decide('approve')} className={primaryButtonClass} data-testid="review-approve">{t('review.approve')}</button>
                <button type="button" disabled={busy || !!holder || !reason} onClick={() => void decide('reject')} className={secondaryButtonClass} data-testid="review-reject">{t('review.reject')}</button>
              </div>
              <div className="flex flex-wrap gap-2">
                {!review.escalate && <button type="button" disabled={busy || !!holder} onClick={() => void decide('escalate')} className={secondaryButtonClass} data-testid="review-escalate">{t('review.escalate')}</button>}
                {!review.assigned_to && !holder && <button type="button" disabled={busy} onClick={() => void claim()} className={secondaryButtonClass} data-testid="review-claim">{t('review.claim')}</button>}
              </div>
            </>
          )}
          {canCheckAgain && !edited && !holder && !review.escalate && (review.status === 'checking' || (review.status === 'in_review' && review.hold_cause === 'check_failed')) && <CheckAgain review={review} />}
          {canUndo && <button type="button" disabled={busy} onClick={() => void decide('undo')} className={secondaryButtonClass} data-testid="review-undo">{t('review.undo')}</button>}
        </HelpCard>
        </div>
      </aside>

      <div className="min-w-0 space-y-6 lg:col-span-2">
        <div id="review-flags" className="scroll-mt-24">
          <FlagList
            detail={detail}
            decisive={decisive}
            poster={media.poster}
            pictureHosts={pictureHosts}
            revealed={revealed}
            onReveal={(f) => void reveal(f)}
            onPlay={plays ? seek : undefined}
            position={plays ? position : undefined}
            childSafetyHref={childSafetyHref}
            all={allFlags}
            onShowAll={() => setAllFlags(true)}
          />
        </div>

        {!isPost && (subject?.description || subject?.tags.length) ? (
          <HelpCard help="moderation.review-metadata" className={cardClass} data-testid="review-metadata">
            <h2 className="mb-2 font-semibold text-fg">{t('review.metadata')}</h2>
            <p dir="auto" className="own-dir whitespace-pre-wrap break-words text-start text-fg [unicode-bidi:plaintext]">{subject.description}</p>
          </HelpCard>
        ) : null}

        <DecisionsList detail={detail} />
      </div>
    </div>
  );
}
