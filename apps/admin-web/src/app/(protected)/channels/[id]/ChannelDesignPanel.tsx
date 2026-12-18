'use client';

/**
 * Videos admin › Channels › a channel › Design (wiki AUN-CHANNEL-DESIGN §14.4): the published design
 * (theme, modes, colour, font and its contrast checks), its versions and the last publish job; and
 * Reset to the platform default, with a reason the owner is shown. A failed publish job is retried
 * from the Jobs card on this page.
 */
import { CHANNEL_DESIGN_RESET_REASON, type ChannelDesignAdminView, type ChannelDesignReset } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatNumber, type MessageKey } from '@/i18n/translate';
import { ActionFeedback, ConfirmButton, useContentAction } from '@/components/content/actions';
import { Chip, Notice, SectionCard } from '@/components/content/parts';
import { Tip } from '@/components/help/Tip';

interface Props {
  channelId: string;
  /** null: it could not be read */
  view: ChannelDesignAdminView | null;
  canReset: boolean;
  /** lib/api/content resetChannelDesign (passed in: ChannelDesignCard) */
  reset: (channelId: string, reason: string) => Promise<ActionResult<{ reset: ChannelDesignReset | null }>>;
}

const themeOf = (ref: string | null) => (ref ? ref.split('@')[0] : null);

export function ChannelDesignPanel({ channelId, view, canReset, reset: resetDesign }: Props) {
  const { t, locale } = useLanguage();
  const { run, busy, error, message } = useContentAction();

  if (!view) {
    return (
      <SectionCard help="channels.design" title={t('channels.design.title')} id="channel-design" testId="channel-design">
        <Notice testId="channel-design-error">{t('channels.design.readFailed')}</Notice>
      </SectionCard>
    );
  }
  const { published, history, job, reset, entitled } = view;
  const ratio = (n: number) => formatNumber(Math.round(n * 10) / 10, locale);

  return (
    <SectionCard help="channels.design" title={t('channels.design.title')} id="channel-design" testId="channel-design">
      {!entitled && <p className="text-sm text-fg-muted mb-3" data-testid="channel-design-not-in-tier">{t('channels.design.notInTier')}</p>}
      {published ? (
        <div className="space-y-3">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="channel-design-summary">
            <dt className="text-fg-muted">{t('channels.design.version')}</dt>
            <dd>{t('channels.design.versionAt', { version: formatNumber(published.version, locale), date: formatDate(published.publishedAt, locale, true) })}</dd>
            <dt className="text-fg-muted">{t('channels.design.theme')}</dt>
            <dd>{themeOf(published.themeRef) ?? t('channels.design.siteTheme')}</dd>
            <dt className="text-fg-muted">{t('channels.design.modes')}</dt>
            <dd>{t(`channels.design.mode.${published.modes}` as MessageKey)}</dd>
            <dt className="text-fg-muted">{t('channels.design.colour')}</dt>
            <dd className="flex items-center gap-2">
              {published.accent ? (
                <>
                  <Tip help="channels.design-colour" icon detail={published.accent} className="inline-flex size-11 shrink-0 items-center justify-center">
                    <span aria-hidden="true" className="inline-block size-4 rounded border border-border" style={{ background: published.accent }} />
                  </Tip>
                  <span dir="ltr" className="font-mono">{published.accent}</span>
                </>
              ) : t('channels.design.themeColours')}
            </dd>
            <dt className="text-fg-muted">{t('channels.design.font')}</dt>
            <dd>{t(`channels.design.fonts.${published.font}` as MessageKey)}</dd>
          </dl>
          {published.clamped.length > 0 && <p className="text-xs text-fg-muted">{t('channels.design.adjusted')}</p>}
          {(['light', 'dark'] as const).filter((mode) => (published.checks[mode] ?? []).length > 0).map((mode) => (
            <details key={mode} className="text-sm" data-testid={`channel-design-checks-${mode}`}>
              <summary className="cursor-pointer">{t('channels.design.checks', { mode: t(`channels.design.checkMode.${mode}` as MessageKey) })}</summary>
              <table className="mt-2 w-full text-xs">
                <thead>
                  <tr className="text-fg-muted text-start">
                    <th className="text-start font-normal">{t('channels.design.pair')}</th>
                    <th className="text-start font-normal">{t('channels.design.ratio')}</th>
                  </tr>
                </thead>
                <tbody>
                  {published.checks[mode]!.map((check, i) => (
                    <tr key={i}>
                      <td className="py-0.5">
                        <span dir="ltr" className="inline-flex items-center gap-1 font-mono">
                          <Tip help="channels.design-colour" icon detail={`${check.fg} / ${check.bg}`} className="inline-flex size-11 shrink-0 items-center justify-center">
                            <span aria-hidden="true" className="inline-block size-3 rounded-sm border border-border" style={{ background: check.fg }} />
                          </Tip>
                          {check.fg} / {check.bg}
                        </span>
                      </td>
                      <td className="py-0.5">
                        {check.ratio >= check.min ? '✓ ' : '✗ '}
                        {t('channels.design.ratioValue', { ratio: ratio(check.ratio), min: ratio(check.min), one: formatNumber(1, locale) })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ))}
        </div>
      ) : (
        <p className="text-sm text-fg-muted" data-testid="channel-design-none">{t('channels.design.none')}</p>
      )}

      {job && (
        <p className="mt-3 text-sm flex flex-wrap items-center gap-2" data-testid="channel-design-job">
          {t('channels.design.lastJob')}
          <Chip help="channels.design-job" tone={job.status === 'failed' ? 'bad' : job.status === 'succeeded' ? 'good' : 'neutral'}>{t(`jobs.statuses.${job.status}` as MessageKey)}</Chip>
          {job.status === 'failed' && <span className="text-fg-muted">{t('channels.design.retryInJobs')}</span>}
        </p>
      )}

      {history.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-semibold mb-1">{t('channels.design.history')}</h3>
          <ul className="text-sm space-y-0.5" data-testid="channel-design-history">
            {history.map((h) => (
              <li key={h.version}>
                {t('channels.design.versionLine', { version: formatNumber(h.version, locale), date: formatDate(h.publishedAt, locale, true) })}
                {published?.version === h.version && <span className="ms-2"><Chip help="channels.design-live" tone="good">{t('channels.design.live')}</Chip></span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {reset && (
        <div className="mt-4 text-sm border-s-2 border-border ps-3" data-testid="channel-design-reset-info">
          <div>{t('channels.design.resetOn', { date: formatDate(reset.at, locale, true) })}</div>
          <p className="text-fg-muted" dir="auto">{reset.reason}</p>
        </div>
      )}

      {canReset && published && (
        <div className="mt-4">
          <ConfirmButton
            label={t('channels.design.reset')}
            title={t('channels.design.resetTitle')}
            body={t('channels.design.resetBody')}
            confirmLabel={t('channels.design.reset')}
            withReason
            reasonMinLength={CHANNEL_DESIGN_RESET_REASON.min}
            reasonMaxLength={CHANNEL_DESIGN_RESET_REASON.max}
            reasonHint={t('channels.design.reasonHint', { min: formatNumber(CHANNEL_DESIGN_RESET_REASON.min, locale), max: formatNumber(CHANNEL_DESIGN_RESET_REASON.max, locale) })}
            danger
            busy={busy === 'design-reset'}
            disabled={!!busy}
            testId="channel-design-reset"
            onConfirm={(reason) => run('design-reset', () => resetDesign(channelId, reason), { success: t('channels.design.resetDone') })}
          />
        </div>
      )}
      <ActionFeedback error={error} message={message} />
    </SectionCard>
  );
}
