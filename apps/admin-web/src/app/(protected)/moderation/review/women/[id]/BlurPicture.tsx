'use client';

/** A picture: the clear one, covered until somebody asks for it, beside what everybody sees; and the two answers. */
import { useState } from 'react';
import { TryAgain } from '@/components/blur-women/RowActions';
import { HelpCard } from '@/components/help/HelpCard';
import { cardClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { BlurCaseView, BlurLook } from '@/lib/api/blur-women-types';
import type { Decide } from './BlurCase';

export interface CaseProps {
  detail: BlurCaseView;
  busy: boolean;
  look: BlurLook | null;
  lookNow: () => Promise<void>;
  decide: Decide;
  /** The last decision can be undone still: nothing else is decided before that */
  undoable: boolean;
}
const frame = 'flex w-full items-center justify-center overflow-hidden rounded bg-surface-2';
/** Without a picture; with one the frame is as high as that */
const empty = `${frame} min-h-48`;
const picture = 'max-h-[32rem] w-full object-contain';

export function BlurPicture({ detail, busy, look, lookNow, decide, undoable }: CaseProps) {
  const { t } = useLanguage();
  const [broken, setBroken] = useState(false);
  const blurred = detail.shown === 'women';
  const decided = detail.status === 'decided';
  const clear = look?.url && !broken;
  return (
    <HelpCard help="moderation.women-decision" className={`${cardClass} space-y-5`} data-testid="women-picture">
      {/* The card's "!" is beside the short caption, so the pictures may take the whole width */}
      <div className="grid gap-4 !pe-0 sm:grid-cols-2">
        {blurred && (
          <figure className="space-y-2">
            <figcaption className="text-sm text-fg-muted">{t('blurWomen.thePicture')}</figcaption>
            <div className={clear ? frame : empty} data-testid="women-clear">
              {look && !clear && <p className="p-4 text-center text-sm text-fg">{t('blurWomen.noPicture')}</p>}
              {clear && (
                // eslint-disable-next-line @next/next/no-img-element -- signed for a few hours, for who asked
                <img src={look.url!} alt={t('blurWomen.thePicture')} className={picture} referrerPolicy="no-referrer" onError={() => setBroken(true)} />
              )}
              {!look && <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void lookNow()} data-testid="women-look">{t('blurWomen.showPicture')}</button>}
            </div>
            <p role="status" className="text-xs text-fg-muted empty:hidden">{look && t('blurWomen.lookRecorded')}</p>
          </figure>
        )}
        <figure className="space-y-2">
          <figcaption className="text-sm text-fg-muted">{t('blurWomen.everyoneSees')}</figcaption>
          <div className={detail.image ? frame : empty}>
            {detail.image && (
              // eslint-disable-next-line @next/next/no-img-element -- as everybody gets it
              <img src={detail.image} alt={t('blurWomen.everyoneSees')} className={picture} data-testid="women-shown" />
            )}
          </div>
        </figure>
      </div>
      {detail.shown === 'waiting' ? (
        <p className="text-fg" data-testid="women-not-yet">{t('blurWomen.pictureNotYet')}</p>
      ) : !undoable && (
        <>
          {detail.shown === 'failed' && (
            <div className="space-y-3" data-testid="women-given-up">
              <p className="text-fg">{t('blurWomen.given.picture')}</p>
              <TryAgain kind="picture" subject={detail.subject} />
            </div>
          )}
          <div className="flex flex-wrap gap-3">
            <button type="button" className={primaryButtonClass} disabled={busy} onClick={() => decide({ decision: blurred ? 'show' : 'blur' })} data-testid="women-change">{t(blurred ? 'blurWomen.actions.noWoman' : 'blurWomen.actions.blur')}</button>
            {!decided && <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => decide({ decision: 'keep' })} data-testid="women-keep">{t(blurred ? 'blurWomen.actions.keepBlurred' : 'blurWomen.actions.leavePicture')}</button>}
          </div>
        </>
      )}
    </HelpCard>
  );
}
