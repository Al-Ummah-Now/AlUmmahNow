'use client';

/**
 * A picture or video whose blur somebody says is wrong, or that the team looks at by itself. What was said and what became of
 * the last decision are the same for both; what can be decided is BlurPicture's and BlurVideo's. They start again with another file
 * and with what was decided here. What was refused stays on the page, and so does what was changed and not saved, whether
 * somebody else decided meanwhile or only something new was reported.
 */
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { translateDynamic, type MessageKey } from '@/i18n/translate';
import { blurName, refusalKey, saidLines } from '@/components/blur-women/text';
import { MetaLine } from '@/components/content/parts';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { Sep } from '@/components/Sep';
import { ErrorAlert, cardClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { decideBlurCase, lookAtBlurCase, undoBlurCase } from '@/lib/api/blur-women';
import type { BlurCaseView, BlurLook, BlurResult } from '@/lib/api/blur-women-types';
import { BlurPicture } from './BlurPicture';
import { BlurVideo } from './BlurVideo';

export type Decide = (body: Omit<Parameters<typeof decideBlurCase>[1], 'version'>) => void;
const UNDO_MS = 10 * 60_000;
const LOG: Record<string, MessageKey> = { looked: 'auditLog.actions.blur_correction_looked', undone: 'auditLog.actions.blur_correction_undone' };

/** What the last decision did, in words. Null: nothing is decided */
export function afterKey({ kind, decision, applied, shown }: Pick<BlurCaseView, 'kind' | 'decision' | 'applied' | 'shown'>): MessageKey | null {
  if (!decision) return null;
  if (applied === 'failed') return 'blurWomen.after.makingFailed';
  if (applied === 'waits') return 'blurWomen.after.making';
  if (applied === 'due') return 'blurWomen.after.due';
  if (kind === 'picture') return decision === 'show' ? 'blurWomen.after.pictureShown' : decision === 'blur' ? 'blurWomen.after.pictureBlurred' : shown === 'women' ? 'blurWomen.after.pictureKept' : 'blurWomen.after.pictureLeft';
  return decision === 'show' || (decision === 'people' && shown === 'clear') ? 'blurWomen.after.videoShown' : decision === 'people' ? 'blurWomen.after.videoReady' : 'blurWomen.after.videoLeft';
}

/** How often it was decided, and undone. A report changes the case too, and not this */
const decisionsOf = ({ log }: BlurCaseView) => log.filter((line) => line.action !== 'looked').length;
/** The clear version is shown beside what it was asked for: with anything new but a report everybody's is shown again */
const lookedAt = (detail: BlurCaseView) => [detail.encode, decisionsOf(detail), detail.shown, detail.applied].join();

export function BlurCase({ detail }: { detail: BlurCaseView }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const [calling, setCalling] = useState(false);
  // Until the page is read again it has the version before, and a second press would be refused for the first one
  const [reading, startReading] = useTransition();
  const busy = calling || reading;
  const [refused, setRefused] = useState<string | null>(null);
  const [looked, setLooked] = useState<{ at: string; look: BlurLook } | null>(null);
  const look = looked?.at === lookedAt(detail) ? looked.look : null;
  const decisions = decisionsOf(detail);
  /** What the person has seen, with what they decided themselves */
  const [known, setKnown] = useState({ file: detail.file, decisions });
  const [round, setRound] = useState(0);
  const [now, setNow] = useState<number | null>(null);
  const undoUntil = detail.status === 'decided' && detail.decidedAt !== null ? detail.decidedAt + UNDO_MS : 0;
  useEffect(() => {
    setNow(Date.now());
    const left = undoUntil - Date.now();
    if (left <= 0) return undefined;
    const timer = window.setTimeout(() => setNow(Date.now()), left + 500);
    return () => window.clearTimeout(timer);
  }, [undoUntil]);

  const decidedHere = () =>
    startReading(() => {
      router.refresh();
      setRound((n) => n + 1);
      setKnown({ file: detail.file, decisions: decisions + 1 });
    });
  async function run<T>(call: () => Promise<BlurResult<T>>, then: (data: T) => void = decidedHere) {
    setCalling(true);
    setRefused(null);
    setKnown({ file: detail.file, decisions });
    const r = await call().catch(() => ({ ok: false as const, status: 500, reason: null }));
    setCalling(false);
    if (r.ok) return then(r.data);
    setRefused(r.reason ?? 'failed');
    if (r.status === 409) startReading(() => router.refresh());
  }
  const decide: Decide = (body) => void run(() => decideBlurCase(detail.id, { ...body, version: detail.version }));
  const lookNow = () => run(() => lookAtBlurCase(detail.id), (data) => setLooked({ at: lookedAt(detail), look: data }));
  const error = ((): MessageKey | null => {
    if (detail.file !== known.file) return 'blurWomen.errors.otherFile';
    if (decisions > known.decisions) return 'blurWomen.errors.changed';
    if (refused !== 'changed') return refused ? refusalKey(refused) : null;
    return reading ? null : detail.kind === 'video' ? 'blurWomen.errors.reportedVideo' : 'blurWomen.errors.reported';
  })();

  const { name, parts } = blurName(detail, t, locale);
  const blurs = detail.requests.filter((r) => r.want === 'blur');
  const shows = detail.requests.filter((r) => r.want === 'show');
  const lines = saidLines({ kind: detail.kind, byOwner: shows.some((r) => r.owner), show: shows.length, blur: blurs.filter((r) => r.atMs === null).length, blurAtMs: null }, t, locale);
  const places = [...new Set(blurs.flatMap((r) => r.atMs ?? []))].sort((a, b) => a - b).map((atMs) => ({ atMs, count: blurs.filter((r) => r.atMs === atMs).length }));
  const after = detail.status === 'decided' ? afterKey(detail) : null;
  const canUndo = now !== null && now < undoUntil;
  const ownerHears = canUndo && detail.tellsOwner && detail.applied !== 'waits' && detail.applied !== 'failed';
  const shared = { detail, busy, look, lookNow, decide, undoable: canUndo };

  return (
    <>
      <HelpCard help="moderation.women-case" className={`${cardClass} space-y-4`} data-testid="women-case">
        <div>
          <h1 className="own-dir break-words text-xl font-bold text-fg" dir="auto">{name}</h1>
          <MetaLine className="text-sm text-fg-muted" locale={locale} parts={parts} />
        </div>
        {lines.map((line) => <p key={line} className="border-s-4 border-accent bg-surface-2 px-4 py-3 text-fg" data-testid="women-said">{detail.kind === 'picture' && line === t('blurWomen.says.ownerPicture') ? t('blurWomen.says.ownerPictureLong') : `${line}.`}</p>)}
        {after && (
          <div className="space-y-3" data-testid="women-after">
            <p role="status" className="text-fg">
              {t(after)}{canUndo && <>{' '}{t(!ownerHears ? 'blurWomen.after.undo' : detail.kind === 'picture' ? 'blurWomen.after.undoTells' : 'blurWomen.after.undoTellsVideo')}</>}
            </p>
            {canUndo && <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void run(() => undoBlurCase(detail.id, detail.version))} data-testid="women-undo">{t('blurWomen.actions.undo')}</button>}
          </div>
        )}
        {error && <ErrorAlert testId="women-refused">{t(error)}</ErrorAlert>}
        {detail.log.length > 0 && (
          <details className="text-sm [&:not([open])]:-mb-3" data-testid="women-history">
            <summary className="min-h-11 cursor-pointer py-2 text-link">{t('blurWomen.history')}</summary>
            <ul className="space-y-2">
              {[...detail.log].reverse().map((line, i) => (
                <li key={`${line.at}-${i}`} data-action={line.action}>
                  <p className="text-fg">{LOG[line.action] ? t(LOG[line.action]!) : translateDynamic(t, 'blurWomen.decision', line.action)}</p>
                  <p className="text-xs text-fg-muted">{line.actorName || t('blurWomen.somebody')}<Sep /><LocalTime value={line.at} withTime /></p>
                </li>
              ))}
            </ul>
          </details>
        )}
      </HelpCard>
      {detail.kind === 'picture' ? <BlurPicture key={`${lookedAt(detail)}:${round}`} {...shared} /> : <BlurVideo key={`${detail.file}:${round}`} {...shared} decisions={decisions} title={name} places={places} />}
    </>
  );
}
