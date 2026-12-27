'use client';

/**
 * One video of the kids check. Left: the video itself and why the check answered as it did, each reason with the
 * words or the time it is about (a time moves the player). Right: the state, what a person can do, what happened in
 * the current attempt, and who decided what before.
 */
import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { isKidsCriterion } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { UserName } from '@/components/audit/UserName';
import { HelpCard } from '@/components/help/HelpCard';
import { KidsReasonLine, KidsStateChip, KidsTranscriptJob } from '@/components/kids-check/parts';
import { kidsWaitKey } from '@/components/kids-check/wait-key';
import { CellValue } from '@/components/list/Cell';
import { LocalTime } from '@/components/LocalTime';
import { Select } from '@/components/select/Select';
import { Sep } from '@/components/Sep';
import { ErrorAlert, cardClass, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic, type MessageKey } from '@/i18n/translate';
import type { ActionResult } from '@/lib/api/errors';
import { decideKidsCheck, moveOutOfKids, recheckKids, removeKidsMark } from '@/lib/api/kids-check';
import type { KidsCheckDetailView } from '@/lib/api/kids-check-types';
import { categoryLabel } from '@/lib/category-label';
import { reportError } from '@/lib/errors/reporter';
import { adminVideoTitle } from '@/lib/video-title';
import { playFrom } from '@/lib/player-seek';
import { LEAD_MS } from '@/lib/review-flags';
import { VideoPlayer } from '../../../../videos/[id]/VideoPlayer';
import { returnTo } from '@/lib/list/return-trail';

const LIST = '/moderation/review/kids';
const ERRORS: Record<string, MessageKey> = {
  kids_changed_since: 'kidsCheck.errors.changedSince',
  kids_kids_category: 'kidsCheck.errors.kidsCategory',
  kids_not_marked: 'kidsCheck.errors.notMarked',
  kids_still_kids: 'kidsCheck.errors.stillKids',
  kids_age_restricted: 'kidsCheck.actions.ageRestricted',
  not_found: 'kidsCheck.errors.gone',
  forbidden: 'kidsCheck.errors.forbidden',
};

interface Props {
  detail: KidsCheckDetailView;
  media: { playUrl: string | null; videoUrl: string | null; sources?: ReadonlyArray<{ src: string }> };
  /** Whether this admin can open the video's own admin page */
  videoPage: boolean;
  /** The caption job that writes down what is said, for an admin who may open it */
  transcriptHref: string | null;
}

export function KidsCheckItem({ detail, media, videoPage, transcriptHref }: Props) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const player = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const { video, categories } = detail;
  const title = adminVideoTitle({ id: detail.videoId, title: video?.title, titleLocalized: video?.titleLocalized }, locale) ?? detail.videoId;
  const description = video?.descriptionLocalized?.[locale] || video?.description;
  // Nobody can call it suitable then (admin-api refuses it too), so the button says why instead of failing
  const cannotBeSuitable = !video ? 'noVideo' : video.ageRestricted ? 'ageRestricted' : null;
  const choices = categories.filter((c) => !c.kids && !c.retired);

  async function run(action: string, done: MessageKey, call: () => Promise<ActionResult<KidsCheckDetailView | null>>) {
    setBusy(true);
    setError('');
    setDone('');
    try {
      const r = await call();
      if (!r.ok) {
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action } });
        setError(t((r.code && ERRORS[r.code]) || 'kidsCheck.errors.failed'));
        // Someone edited or decided it meanwhile: show it as it is now
        if (r.status === 409) router.refresh();
        return;
      }
      setDone(t(done));
      // No longer for kids: it has left this list
      if (r.data === null) router.push(returnTo(LIST));
      else router.refresh();
    } catch (e) {
      reportError(e, { shown: true, extra: { action } });
      setError(t('kidsCheck.errors.failed'));
    } finally {
      setBusy(false);
    }
  }

  const seek = (ms: number) => {
    const el = player.current?.querySelector('video');
    if (el) playFrom(el, Math.max(0, ms - LEAD_MS));
  };

  const decide = (suitable: boolean) => run(suitable ? 'suitable' : 'not_suitable', suitable ? 'kidsCheck.done.suitable' : 'kidsCheck.done.not_suitable', () => decideKidsCheck(detail.videoId, suitable, detail.contentKey));

  const stateText = () => {
    if (detail.state === 'waiting') return t(`kidsCheck.waitText.${kidsWaitKey(detail.waitReason, detail.transcriptJob)}`);
    if (detail.decidedBy === 'person') return t(detail.state === 'suitable' ? 'kidsCheck.stateText.suitablePerson' : 'kidsCheck.stateText.notSuitablePerson');
    if (detail.held && detail.state === 'needs_person') return t('kidsCheck.stateText.held');
    return t(`kidsCheck.stateText.${detail.state}`);
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="min-w-0 space-y-6 lg:col-span-2">
        <HelpCard help="moderation.kids-video" className={cardClass} data-testid="kids-video">
          <h1 className="own-dir mb-1 break-words text-xl font-bold text-fg" dir="auto">{title}</h1>
          <p className="mb-3 text-sm text-fg-muted">
            {detail.channelName && <><bdi>{detail.channelName}</bdi><Sep /></>}
            {categoryLabel(video?.category, locale, categories) ?? t('kidsCheck.noCategory')}
            {video?.marked && <><Sep />{t('kidsCheck.marked')}</>}
          </p>
          {detail.restricted ? (
            <p className="rounded bg-danger-bg p-4 text-danger-fg" data-testid="kids-restricted">{t('kidsCheck.restrictedText')}</p>
          ) : (
            <>
              {detail.held ? (
                <p className="rounded bg-danger-bg p-4 text-danger-fg" data-testid="kids-held">{t('kidsCheck.heldText')}</p>
              ) : (
                <div ref={player}><VideoPlayer playUrl={media.playUrl} videoUrl={media.videoUrl} sources={media.sources} poster={video?.thumbnailUrl ?? null} title={title} /></div>
              )}
              {description && <p dir="auto" className="own-dir mt-4 whitespace-pre-wrap break-words text-fg" data-testid="kids-description">{description}</p>}
              {!!video?.tags.length && (
                <p className="mt-3 text-sm text-fg-muted" data-testid="kids-tags">
                  {t('kidsCheck.tags')}{' '}
                  {video.tags.map((tag, i) => <span key={tag}>{i > 0 && (locale === 'ar' ? '، ' : ', ')}<bdi>{tag}</bdi></span>)}
                </p>
              )}
            </>
          )}
          <p className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="inline-flex items-center gap-1 text-fg-muted">{t('kidsCheck.videoId')} <CellValue value={detail.videoId} kind="id" testId="kids-video-id" /></span>
            {videoPage && <Link href={`/videos/${encodeURIComponent(detail.videoId)}`} className={linkClass}>{t('kidsCheck.videoPage')}</Link>}
          </p>
        </HelpCard>

        <HelpCard help="moderation.kids-reasons" className={cardClass} data-testid="kids-reasons">
          <h2 className="mb-3 font-semibold text-fg">{t('kidsCheck.reasonsTitle')}</h2>
          {detail.reasons.length === 0 ? (
            <p className="text-fg-muted" data-testid="kids-no-reasons">{t(detail.state === 'suitable' ? 'kidsCheck.noReasonsSuitable' : 'kidsCheck.noReasons')}</p>
          ) : (
            <ul className="space-y-4">
              {detail.reasons.map((r, i) => (
                <li key={`${r.code}-${i}`} className="grid gap-1 sm:grid-cols-[1fr_auto] sm:gap-4">
                  <KidsReasonLine reason={r} onSeek={!detail.held && (media.playUrl || media.videoUrl) ? seek : undefined} />
                  {isKidsCriterion(r.code) && <span className="text-sm text-fg-muted" data-testid="kids-reason-level">{t(`kidsCheck.level.${r.level}`)}</span>}
                </li>
              ))}
            </ul>
          )}
          {detail.checked?.text && (
            <div className="mt-5 border-t border-border pt-4 text-sm" data-testid="kids-checked">
              <h3 className="font-medium text-fg">{t('kidsCheck.readTitle')}</h3>
              <ul className="mt-1 space-y-0.5 text-fg-muted">
                <li>{t('kidsCheck.read.text')}</li>
                <li>{t(detail.checked.picture ? 'kidsCheck.read.picture' : 'kidsCheck.read.noPicture')}</li>
                <li>{t(detail.checked.transcript ? `kidsCheck.read.captions_${detail.checked.captionsBy ?? 'machine'}` : detail.reasons.some((r) => r.code === 'no_speech') ? 'kidsCheck.read.noSpeech' : 'kidsCheck.read.noCaptions')}</li>
                <li>{detail.checked.frames > 0 ? t('kidsCheck.read.frames', { count: detail.checked.frames }) : t('kidsCheck.read.noFrames')}</li>
              </ul>
            </div>
          )}
        </HelpCard>
      </div>

      <aside className="min-w-0 space-y-6">
        <HelpCard help="moderation.kids-decision" className={`${cardClass} space-y-4`} data-testid="kids-decision">
          <h2 className="font-semibold text-fg">{t('kidsCheck.decisionTitle')}</h2>
          <div className="space-y-2" data-testid="kids-current" data-state={detail.state}>
            <KidsStateChip state={detail.state} waitReason={detail.waitReason} large />
            <p className="text-sm text-fg">{stateText()}</p>
            <KidsTranscriptJob href={transcriptHref} className="block text-sm" />
            {detail.decidedAt !== null && (
              <p className="text-sm text-fg-muted">
                {detail.decidedBy === 'person' ? <bdi>{detail.decidedName ?? t('kidsCheck.aPerson')}</bdi> : t('kidsCheck.byCheck')}<Sep /><LocalTime value={detail.decidedAt} withTime />
              </p>
            )}
            {detail.askedAt !== null && <p className="text-sm text-fg" data-testid="kids-asked">{t('kidsCheck.askedText')} <span className="text-fg-muted"><LocalTime value={detail.askedAt} withTime /></span></p>}
            {detail.lastError && <div className="text-sm text-danger-fg"><CellValue value={detail.lastError} kind="error" mono testId="kids-last-error" /></div>}
          </div>
          {error && <ErrorAlert testId="kids-action-error">{error}</ErrorAlert>}
          <p role="status" className="text-sm text-fg empty:hidden" data-testid="kids-action-done">{done}</p>
          {!detail.restricted && (
            <>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={primaryButtonClass} disabled={busy || !!cannotBeSuitable || (detail.state === 'suitable' && detail.decidedBy === 'person')} aria-describedby="kids-decide-hint" onClick={() => void decide(true)} data-testid="kids-suitable">{t('kidsCheck.actions.suitable')}</button>
                <button type="button" className={secondaryButtonClass} disabled={busy || (detail.state === 'not_suitable' && detail.decidedBy === 'person')} onClick={() => void decide(false)} data-testid="kids-not-suitable">{t('kidsCheck.actions.notSuitable')}</button>
              </div>
              <p id="kids-decide-hint" className="text-xs text-fg-muted">{t(`kidsCheck.actions.${cannotBeSuitable ?? 'decideHint'}`)}</p>
              <div className="space-y-2 border-t border-border pt-4">
                <label htmlFor="kids-move" className="block text-sm font-medium text-fg">{t('kidsCheck.actions.move')}</label>
                <div className="flex flex-wrap gap-2">
                  <Select id="kids-move" value={category} onChange={(e) => setCategory(e.target.value)} className={`${fieldClass} min-w-40 flex-1`} data-testid="kids-move-category">
                    <option value="">{t('kidsCheck.actions.chooseCategory')}</option>
                    {choices.map((c) => <option key={c.value} value={c.value}>{c.label[locale] || c.label.en}</option>)}
                  </Select>
                  <button type="button" className={secondaryButtonClass} disabled={busy || !category} onClick={() => void run('move', 'kidsCheck.done.move', () => moveOutOfKids(detail.videoId, category))} data-testid="kids-move">{t('kidsCheck.actions.moveButton')}</button>
                </div>
              </div>
              {video?.marked && (
                <div className="space-y-2 border-t border-border pt-4">
                  <button type="button" className={secondaryButtonClass} disabled={busy || video.kidsCategory} onClick={() => void run('unmark', 'kidsCheck.done.unmark', () => removeKidsMark(detail.videoId))} aria-describedby="kids-unmark-hint" data-testid="kids-unmark">{t('kidsCheck.actions.unmark')}</button>
                  <p id="kids-unmark-hint" className="text-xs text-fg-muted">{t(video.kidsCategory ? 'kidsCheck.actions.unmarkInCategory' : 'kidsCheck.actions.unmarkHint')}</p>
                </div>
              )}
              <div className="space-y-2 border-t border-border pt-4">
                <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void run('recheck', 'kidsCheck.done.recheck', () => recheckKids(detail.videoId))} aria-describedby="kids-recheck-hint" data-testid="kids-recheck">{t('kidsCheck.actions.recheck')}</button>
                <p id="kids-recheck-hint" className="text-xs text-fg-muted">{t('kidsCheck.actions.recheckHint')}</p>
              </div>
            </>
          )}
        </HelpCard>

        {detail.log.length > 0 && (
          <HelpCard help="moderation.kids-log" className={cardClass} data-testid="kids-log">
            <h2 className="mb-1 font-semibold text-fg">{t('kidsCheck.logTitle')}</h2>
            {detail.attempts > 1 && <p className="mb-2 text-sm text-fg-muted">{t('kidsCheck.attempt', { count: detail.attempts })}</p>}
            <ol className="space-y-2 text-sm">
              {detail.log.map((line, i) => (
                <li key={`${line.at}-${i}`} data-testid="kids-log-line" data-event={line.event}>
                  <p className="text-fg">
                    {translateDynamic(t, 'kidsCheck.log', line.event)}
                    {line.event === 'decided' && line.detail && <>{locale === 'ar' ? '، ' : ', '}{translateDynamic(t, 'kidsCheck.state', line.detail)}</>}
                  </p>
                  <p className="text-xs text-fg-muted"><LocalTime value={line.at} withTime clock /></p>
                  {line.event === 'transcript_off' && line.detail && <p className="text-xs text-fg-muted">{translateDynamic(t, 'kidsCheck.transcriptOff', line.detail)}</p>}
                  {(line.event === 'transcript_wait' || line.event === 'transcript_failed') && <KidsTranscriptJob href={transcriptHref} className="text-xs" />}
                  {line.event === 'failed' && line.detail && <CellValue value={line.detail} kind="error" mono className="text-xs text-fg-muted" />}
                </li>
              ))}
            </ol>
            {detail.model && <p className="mt-3 text-xs text-fg-muted">{t('kidsCheck.model')} <bdi dir="ltr" className="break-all font-mono">{detail.model}</bdi></p>}
          </HelpCard>
        )}

        {detail.history.length > 0 && (
          <HelpCard help="moderation.kids-history" className={cardClass} data-testid="kids-history">
            <h2 className="mb-2 font-semibold text-fg">{t('kidsCheck.historyTitle')}</h2>
            <ul className="space-y-2 text-sm">
              {detail.history.map((h, i) => (
                <li key={`${h.at}-${i}`} data-testid="kids-history-row" data-action={h.action}>
                  <p className="text-fg">
                    {translateDynamic(t, 'kidsCheck.history', h.action)}
                    {h.action === 'category_set' && typeof h.details?.category === 'string' && <>{' '}<bdi>{categoryLabel(h.details.category, locale, categories)}</bdi></>}
                  </p>
                  <p className="text-xs text-fg-muted">{h.actorName || (h.actorId ? <UserName id={h.actorId} showEmail={false} /> : t('kidsCheck.byCheck'))}<Sep /><LocalTime value={h.at} withTime /></p>
                </li>
              ))}
            </ul>
          </HelpCard>
        )}
      </aside>
    </div>
  );
}
