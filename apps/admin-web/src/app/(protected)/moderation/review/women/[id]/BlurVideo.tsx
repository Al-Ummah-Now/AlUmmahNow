'use client';

/** A video: who is blurred in it, person by person, and the places of somebody the check missed. Nothing is sent before Save, which is the last thing on the page. */
import { useEffect, useId, useRef, useState } from 'react';
import { formatClock, formatPercent } from '@al-ummah/shared-types';
import { TryAgain } from '@/components/blur-women/RowActions';
import { HelpCard } from '@/components/help/HelpCard';
import { cardClass, fieldClass, fieldInvalidClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { BlurMedia, BlurPerson, Box } from '@/lib/api/blur-women-types';
import { fits, parseClock } from '@/lib/blur-box';
import { isTouched, keptChoices, marksChanged, marksOf, nextKey, rebaseMarks, samePeople, type Mark } from '@/lib/blur-draft';
import { playFrom } from '@/lib/player-seek';
import { LEAD_MS } from '@/lib/review-flags';
import { VideoPlayer } from '../../../../videos/[id]/VideoPlayer';
import { BoxLayer, type ShownBox } from './BoxLayer';
import type { CaseProps } from './BlurPicture';
import { PlayBar } from './PlayBar';

const NEW_BOX: Box = [0.35, 0.15, 0.65, 0.85];
const NEW_MS = 10_000;
/** A person is outlined where the check saw them, and not once the video went on */
const SPOT_MS = 700;
/** After this the page says why no box can be drawn: most videos show their picture before */
const PICTURE_LATE_MS = 5000;

export function BlurVideo({ detail, busy, look, lookNow, decide, undoable, decisions, title, places }: CaseProps & { /** How often it was decided */ decisions: number; title: string; places: { atMs: number; count: number }[] }) {
  const { t, locale } = useLanguage();
  const video = detail.video!;
  const player = useRef<HTMLDivElement>(null);
  const hint = useId();
  const clock = (ms: number) => formatClock(locale, Math.floor(ms / 1000));
  const [now, setNow] = useState(0);
  const [spot, setSpot] = useState<BlurPerson | null>(null);
  const [blurred, setBlurred] = useState<Record<number, boolean>>({});
  const [marks, setMarks] = useState<Mark[]>(() => marksOf(video.marks, clock));
  const [nobody, setNobody] = useState(false);
  /** Somebody else decided while there was something changed here */
  const [kept, setKept] = useState(false);
  const [base, setBase] = useState({ video, decisions });
  /** The player has it only while there is something to play, and another one when that came back */
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  /** The player shows a picture to draw on, and its length in milliseconds */
  const [picture, setPicture] = useState(false);
  const [length, setLength] = useState(Infinity);
  const [failed, setFailed] = useState(false);
  const [late, setLate] = useState(false);

  const isBlurred = (p: BlurPerson) => !nobody && (blurred[p.n] ?? p.blurred);
  const changed = base.video.people.filter((p) => isBlurred(p) !== p.blurred);
  const dirty = nobody || changed.length > 0 || marksChanged(marks, base.video.marks);
  // The case was read again: what was changed here goes on over what is saved now
  if (base.video !== video) {
    setBase({ video, decisions });
    setMarks(rebaseMarks(marks, base.video.marks, video.marks, clock));
    setBlurred(keptChoices(blurred, base.video.people, video.people));
    if (!samePeople(base.video.people, video.people)) setNobody(false);
    if (dirty && decisions !== base.decisions) setKept(true);
  }
  const drop = () => {
    setMarks(marksOf(video.marks, clock));
    setBlurred({});
    setNobody(false);
    setKept(false);
  };

  useEffect(() => {
    setPicture(false);
    setLength(Infinity);
    if (!el) return undefined;
    const tick = () => setNow(el.currentTime * 1000);
    const read = () => {
      setPicture(el.videoWidth > 0);
      setLength(el.duration > 0 ? el.duration * 1000 : Infinity);
    };
    read();
    const heard: [string, () => void][] = [['timeupdate', tick], ['seeked', tick], ...['loadedmetadata', 'durationchange', 'resize', 'emptied'].map((event): [string, () => void] => [event, read])];
    for (const [event, listen] of heard) el.addEventListener(event, listen);
    return () => { for (const [event, listen] of heard) el.removeEventListener(event, listen); };
  }, [el]);
  const ready = picture && !failed;
  useEffect(() => {
    setLate(false);
    if (ready) return undefined;
    const timer = window.setTimeout(() => setLate(true), PICTURE_LATE_MS);
    return () => window.clearTimeout(timer);
  }, [ready]);

  const past = (m: Mark) => m.fromMs !== null && m.fromMs >= length;
  const wrong = marks.some((m) => !fits(m.fromMs, m.toMs) || past(m));
  const unseen = !ready && marks.some(isTouched);
  const open = video.check !== 'waiting' && !undoable;
  const drawing = open && !nobody && marks.length > 0;
  const givenUp = video.check === 'failed' || video.check === 'long';

  const see = (p: BlurPerson) => {
    if (!el) return;
    el.pause();
    el.currentTime = p.atMs / 1000;
    setSpot(p);
    setNow(p.atMs);
  };
  const choose = (p: BlurPerson, blur: boolean) => {
    // Leaving "nobody": the others go back to what they were set to
    setNobody(false);
    setBlurred((all) => ({ ...(nobody ? Object.fromEntries(video.people.map((one) => [one.n, false])) : all), [p.n]: blur }));
  };
  const change = (key: number, to: Partial<Mark>) => setMarks((all) => all.map((m) => (m.key === key ? { ...m, ...to } : m)));
  const add = () => {
    if (!el || !ready) return;
    el.pause();
    const fromMs = Math.floor(el.currentTime) * 1000;
    const toMs = fromMs + NEW_MS;
    setNobody(false);
    setNow(el.currentTime * 1000);
    setMarks((all) => [...all, { key: nextKey(all), saved: null, fromMs, toMs, from: clock(fromMs), to: clock(toMs), box: NEW_BOX }]);
  };
  const save = () => {
    if (nobody) return decide({ decision: 'show' });
    // Only who was changed: what was decided about the others before stays as it is
    return decide({ decision: 'people', people: { people: changed.map((p) => ({ n: p.n, show: !isBlurred(p) })), marks: marks.map(({ fromMs, toMs, box }) => ({ fromMs: fromMs!, toMs: toMs!, box })) } });
  };

  const part = (ratio: number) => formatPercent(locale, ratio, { maximumFractionDigits: 0 });
  const whereIs = (n: number, [x0, y0, x1, y1]: Box) => t('blurWomen.marks.where', { n, left: part(x0), top: part(y0), width: part(x1 - x0), height: part(y1 - y0) });
  const number = (n: number) => t('blurWomen.people.person', { n });
  const boxes: ShownBox[] = !open || !ready ? [] : [
    ...(spot && Math.abs(now - spot.atMs) < SPOT_MS ? [{ key: `p${spot.n}`, label: number(spot.n), mark: number(spot.n), box: spot.box }] : []),
    ...(nobody ? [] : marks).flatMap((m, i) => (m.fromMs !== null && m.toMs !== null && now >= m.fromMs - 1 && now <= m.toMs ? [{ key: `m${m.key}`, label: t('blurWomen.marks.box', { n: i + 1 }), mark: t('blurWomen.marks.box', { n: i + 1 }), box: m.box, onChange: (box: Box) => change(m.key, { box }), say: (box: Box) => whereIs(i + 1, box) }] : [])),
  ];
  const shown: BlurMedia = look ? { playUrl: look.playUrl ?? null, videoUrl: null, sources: look.sources } : (detail.preview ?? { playUrl: null, videoUrl: null });

  const canLook = !look && (detail.shown !== 'clear' || !detail.preview);
  /** What brings the picture, where anything does */
  const how = failed ? t('blurWomen.marks.pressAgain') : el ? t('blurWomen.marks.pressPlay') : canLook ? t('blurWomen.marks.pressLook', { button: t('blurWomen.showVideo') }) : '';

  return (
    <HelpCard help="moderation.women-decision" className={`${cardClass} space-y-5`} data-testid="women-video">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold text-fg">{look ? t('blurWomen.video') : t('blurWomen.everyoneSees')}</h2>
        {canLook && <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void lookNow()} data-testid="women-look">{t('blurWomen.showVideo')}</button>}
      </div>
      <p role="status" className="text-xs text-fg-muted empty:hidden">{look && t('blurWomen.lookRecorded')}</p>
      <div ref={player} className="relative">
        <VideoPlayer playUrl={shown.playUrl} videoUrl={shown.videoUrl} sources={shown.sources} poster={detail.image} title={title} controls={!drawing} onAgain={look ? lookNow : undefined} onFailed={setFailed} onVideo={setEl} />
        <BoxLayer player={player} video={el} boxes={boxes} hintId={hint} />
      </div>
      {drawing && <PlayBar video={el} now={now} clock={clock} />}

      {places.length > 0 && (
        <ul className="space-y-2" data-testid="women-places">
          {places.map(({ atMs, count }) => (
            <li key={atMs}>
              <button type="button" className={`${linkClass} text-start underline`} aria-label={t('blurWomen.says.playAt', { time: clock(atMs) })} onClick={() => { if (el) playFrom(el, Math.max(0, atMs - LEAD_MS)); }} data-testid="women-place">
                {t('blurWomen.says.womanAt', { count, time: clock(atMs) })}.
              </button>
            </li>
          ))}
        </ul>
      )}

      {video.check === 'waiting' && <p className="text-fg" data-testid="women-not-yet">{t('blurWomen.notYet')}</p>}
      {(givenUp || video.failed) && (
        <div className="space-y-3" data-testid="women-given-up">
          <p className="max-w-prose text-fg">{givenUp ? t(video.check === 'long' ? 'blurWomen.given.long' : 'blurWomen.given.failed') : `${t('blurWomen.reason.version')}.`}</p>
          <TryAgain kind="video" subject={detail.subject} />
        </div>
      )}

      {kept && dirty && (
        <div role="status" className="space-y-3 border-s-4 border-accent bg-surface-2 px-4 py-3" data-testid="women-kept">
          <p className="max-w-prose text-fg">{t(open ? 'blurWomen.kept.here' : 'blurWomen.kept.later')}</p>
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={drop} data-testid="women-kept-drop">{t('blurWomen.kept.drop')}</button>
        </div>
      )}

      {open && (
        <>
          {video.people.length > 0 ? (
            <section className="space-y-2" aria-labelledby={`${hint}-people`}>
              <h3 id={`${hint}-people`} className="font-semibold text-fg">{t('blurWomen.people.title')}</h3>
              <ul className="divide-y divide-border">
                {video.people.map((p) => (
                  <li key={p.n} className="flex flex-wrap items-center justify-between gap-3 py-3" data-testid="women-person" data-n={p.n}>
                    <button type="button" className="rounded text-start focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" onClick={() => see(p)} data-testid="women-person-see">
                      <span className="block font-medium text-link underline underline-offset-2">{number(p.n)}</span>
                      <span className="block text-sm text-fg-muted">{t('blurWomen.people.range', { from: clock(p.fromMs), to: clock(p.toMs) })}</span>
                    </button>
                    <div role="group" aria-label={t('blurWomen.people.choice', { n: p.n })} className="inline-flex">
                      {[false, true].map((blur) => (
                        <button key={String(blur)} type="button" aria-pressed={isBlurred(p) === blur} disabled={busy} onClick={() => choose(p, blur)} className={`min-h-11 border border-border px-4 py-2 text-sm font-medium first:rounded-s last:rounded-e focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${isBlurred(p) === blur ? 'bg-accent text-on-accent' : 'bg-surface-2 text-fg hover:bg-surface-hover'}`} data-testid={blur ? 'women-person-blur' : 'women-person-show'}>
                          {t(blur ? 'blurWomen.people.blur' : 'blurWomen.people.show')}
                        </button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : video.check === 'done' && <p className="text-fg" data-testid="women-nobody">{t('blurWomen.people.none')}</p>}

          {drawing && (
            <div className="space-y-3" data-testid="women-marks">
              <p className="max-w-prose text-fg">{t('blurWomen.marks.hint')}</p>
              <p id={hint} className="max-w-prose text-sm text-fg-muted">{t('blurWomen.marks.keys')} {t('blurWomen.marks.margin', { seconds: video.marginMs / 1000 })}</p>
              {marks.map((m, i) => {
                const bad = !fits(m.fromMs, m.toMs) || past(m);
                return (
                  <fieldset key={m.key} className="rounded border border-border p-4" data-testid="women-mark">
                    <legend className="px-1 font-medium text-fg">{t('blurWomen.marks.box', { n: i + 1 })}</legend>
                    <div className="flex flex-wrap items-end gap-3">
                      {(['from', 'to'] as const).map((end) => (
                        <label key={end} className="text-sm text-fg-muted">
                          <span className="mb-1 block">{t(`blurWomen.marks.${end}`)}</span>
                          <input type="text" inputMode="text" dir="ltr" autoComplete="off" value={m[end]} disabled={busy} aria-invalid={bad} aria-describedby={bad ? `${hint}-bad-${m.key}` : undefined} onChange={(e) => change(m.key, { [end]: e.target.value, [`${end}Ms`]: parseClock(e.target.value) })} className={`${fieldClass} ${bad ? fieldInvalidClass : ''} w-28`} data-testid={`women-mark-${end}`} />
                        </label>
                      ))}
                      <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => setMarks((all) => all.filter((one) => one.key !== m.key))} data-testid="women-mark-remove">{t('blurWomen.marks.remove')}</button>
                    </div>
                    {bad && <p id={`${hint}-bad-${m.key}`} className="mt-2 text-sm text-danger-fg" data-testid="women-mark-bad">{past(m) ? t('blurWomen.marks.pastEnd', { time: clock(length) }) : t('blurWomen.marks.badTime', { example: clock(185_000) })}</p>}
                  </fieldset>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap gap-3">
            <button type="button" className={secondaryButtonClass} disabled={busy || !ready} aria-describedby={ready ? undefined : `${hint}-picture`} onClick={add} data-testid="women-mark-add">{t('blurWomen.marks.add')}</button>
            {(video.people.length > 0 || video.marks.length > 0) && <button type="button" aria-pressed={nobody} className={`${secondaryButtonClass} aria-pressed:border-accent`} disabled={busy} onClick={() => setNobody((on) => !on)} data-testid="women-nobody-all">{t('blurWomen.people.all')}</button>}
            {detail.status !== 'decided' && <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => decide({ decision: 'keep' })} data-testid="women-keep">{t('blurWomen.actions.leaveVideo')}</button>}
          </div>
          {!ready && (late || failed || !el) && <p id={`${hint}-picture`} className="max-w-prose text-sm text-fg-muted" data-testid="women-no-picture">{t('blurWomen.marks.noPicture')} {how}</p>}
          <div data-save-bar="">
            <button type="button" className={primaryButtonClass} disabled={busy || !dirty || (!nobody && (wrong || unseen))} onClick={save} data-testid="women-save">{t('blurWomen.save')}</button>
          </div>
        </>
      )}
    </HelpCard>
  );
}
