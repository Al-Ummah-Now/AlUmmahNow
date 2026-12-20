'use client';

import { useId, useState } from 'react';
import Link from '@/components/AppLink';
import { useRouter } from 'next/navigation';
import {
  CAPTION_ASR_MODELS,
  CAPTION_AUDIO_CHUNK_MINUTES,
  CAPTION_AUTO_MAX_VIDEO_MINUTES_BOUNDS,
  CAPTION_BUDGET_DAILY_SHARES,
  CAPTION_JOB_ATTEMPTS,
  CAPTION_LANGUAGE_CODES,
  CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS,
  CAPTION_MAX_VIDEO_HOURS,
  CAPTION_MONTHLY_BUDGET_MAX_USD,
  CAPTION_TRANSLATE_MODEL_CHOICES,
  DEEPL_USD_PER_M_CHARS,
  INLINE_DAILY_ITEMS_MAX,
  INLINE_MONTHLY_BUDGET_MAX_USD,
  dailyAllowanceUsd,
  moneyFormat,
  parseDigits,
  type CaptionSettingPath,
} from '@al-ummah/shared-types';
import { listQuranEditions, resetQuranEdition, saveCaptionSettings, setQuranEdition, type CaptionSettings, type CaptionSettingsView as View } from '@/lib/api/captions';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { NumberField } from '@/components/forms/NumberField';
import { Select } from '@/components/select/Select';
import { FeatureStatusLine } from '@/components/features/FeatureStatusLine';
import type { FeatureStates } from '@/lib/features/states';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { SettingSource } from './SettingSource';
import { TargetLanguages, languageName } from './TargetLanguages';
import { DEEPL_KEY_ANCHOR, DeeplKeyPanel } from './DeeplKeyPanel';

import { HelpCard } from '@/components/help/HelpCard';
import { CellValue } from '@/components/list/Cell';
const checkbox = 'mt-1 h-4 w-4 shrink-0 accent-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const LANG = /^[a-z]{2,3}$/;
const label = 'block text-sm font-medium text-fg';
const hint = 'mt-1 block text-sm text-fg-muted';

/** The next UTC midnight: when the daily share resets. */
const nextUtcMidnight = (now = Date.now()) => new Date((Math.floor(now / 86_400_000) + 1) * 86_400_000).toISOString();
/** The next 1st of the month, 00:00 UTC: when the monthly cap resets. */
const nextUtcMonth = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();

/**
 * Captions & translation: every setting that changes how captions are transcribed and translated,
 * each with where its value comes from (default, the admin who set it and when, the environment),
 * the budgets with today's allowance and spend, the jobs waiting for the budget, and links to the
 * related settings elsewhere. Every admin reads it; creators:manage changes it (audited in admin-api).
 */
export function CaptionSettingsView({ view, canManage, features = {}, canManageDeeplKey = false }: { view: View; canManage: boolean; features?: FeatureStates; canManageDeeplKey?: boolean }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const ids = useId();
  const [form, setForm] = useState<CaptionSettings>(view.settings);
  const [deeplLanguages, setDeeplLanguages] = useState(view.settings.translation.deeplLanguages.join(', '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<CaptionSettingPath, string>>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const usd = (value: number, digits = 2) => moneyFormat(locale, 'USD', { minimumFractionDigits: 0, maximumFractionDigits: digits }).format(value);
  const n = (value: number) => formatNumber(value, locale);
  const src = (path: CaptionSettingPath, defaultValue?: React.ReactNode) => <SettingSource source={view.sources?.[path]} testId={`source-${path}`} defaultValue={defaultValue} />;
  const defaults = view.defaults;
  const fieldError = (path: CaptionSettingPath) =>
    fieldErrors[path] ? (
      <span className="mt-1 block text-sm text-danger-fg" role="alert" data-testid={`error-${path}`}>
        {t(`captionSettings.err_${fieldErrors[path]}` as MessageKey)}
      </span>
    ) : null;

  const setTranscription = (patch: Partial<CaptionSettings['transcription']>) => setForm((f) => ({ ...f, transcription: { ...f.transcription, ...patch } }));
  const setTranslation = (patch: Partial<CaptionSettings['translation']>) => setForm((f) => ({ ...f, translation: { ...f.translation, ...patch } }));
  const setInline = (patch: Partial<CaptionSettings['inline']>) => setForm((f) => ({ ...f, inline: { ...f.inline, ...patch } }));

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canManage) return;
    const languages = deeplLanguages.split(/[\s,]+/).map((l) => l.trim().toLowerCase()).filter(Boolean);
    if (languages.some((l) => !LANG.test(l))) {
      setFieldErrors({ 'translation.deeplLanguages': 'unsupported_language' });
      setError(t('captionSettings.invalidLanguages'));
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    setNotice(null);
    try {
      const result = await saveCaptionSettings({ ...form, translation: { ...form.translation, deeplLanguages: languages } });
      if (!result.ok) {
        logger.warn('[caption-settings] Save failed', { status: result.status, code: result.code });
        if (result.fields) setFieldErrors(result.fields as Partial<Record<CaptionSettingPath, string>>);
        setError(result.status === 403 ? t('captionSettings.forbidden') : result.status === 400 ? t('captionSettings.invalid') : t('captionSettings.saveFailed'));
        return;
      }
      setNotice(t('captionSettings.saved'));
      router.refresh();
    } catch (e) {
      logger.error('[caption-settings] Save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('captionSettings.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  const usage = (kind: 'inline' | 'caption' | 'viewer') => view.translations30d.find((r) => r.kind === kind);
  const share = form.budgetDailyShare;
  const shareLabel = (s: number | null) => (s === null ? t('captionSettings.shareNone') : s === 30 ? t('captionSettings.shareDefault', { n: s }) : t('captionSettings.shareN', { n: s }));
  const budgetHeadline = share === null ? t('captionSettings.budgetHeadlineMonthly') : t('captionSettings.budgetHeadlineShare', { n: share });
  const todayAllowance = dailyAllowanceUsd(view.settings.monthlyBudgetUsd, view.settings.budgetDailyShare);
  const inlineAllowance = dailyAllowanceUsd(view.settings.inline.monthlyBudgetUsd, view.settings.budgetDailyShare);
  const spend = view.spend;
  const waiting = view.waitingBudget;
  const waitingHref = '/operations/caption-jobs?filter=waiting_budget';
  const failed = view.failedJobs?.total ?? 0;
  const failedHref = '/operations/caption-jobs?filter=failed';
  const asr = CAPTION_ASR_MODELS.find((m) => m.id === form.model);
  const autoCount = form.translation.languages.filter((l) => l.auto).length;
  const deeplBound = view.environment ? view.environment.deeplKey === 'bound' : view.deeplKeyBound;

  return (
    <div className="space-y-6" data-testid="caption-settings">
      <form onSubmit={save} className="space-y-6" noValidate>
        <fieldset disabled={!canManage || busy} className="min-w-0 space-y-6">
          {/* Budget */}
          <HelpCard help="captions.budget" id={settingAnchorId('caption-budget')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-budget`}>
            <h2 id={`${ids}-budget`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.budgetTitle')}</h2>
            <p className="text-base font-medium text-fg" data-testid="caption-budget-headline">{budgetHeadline}</p>
            <p className="text-sm text-fg-muted mb-4">{t('captionSettings.budgetHint')}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor={`${ids}-budget-usd`}>{t('captionSettings.monthlyBudget')}</label>
                <NumberField decimal id={`${ids}-budget-usd`} min={0} max={CAPTION_MONTHLY_BUDGET_MAX_USD} step={1} className={`${fieldClass} mt-1 w-40`} value={form.monthlyBudgetUsd} onChange={(e) => setForm((f) => ({ ...f, monthlyBudgetUsd: Number(parseDigits(e.target.value)) }))} data-testid="caption-budget" />
                {src('monthlyBudgetUsd', defaults ? t('captionSettings.amountPerMonth', { amount: usd(defaults.monthlyBudgetUsd, 0) }) : undefined)}
                {fieldError('monthlyBudgetUsd')}
              </div>
              <div>
                <label className={label} htmlFor={`${ids}-share`}>{t('captionSettings.dailyShare')}</label>
                <Select id={`${ids}-share`} className={`${fieldClass} mt-1 w-full sm:max-w-md`} value={share === null ? 'none' : String(share)} onChange={(e) => setForm((f) => ({ ...f, budgetDailyShare: e.target.value === 'none' ? null : Number(e.target.value) }))} data-testid="caption-daily-share">
                  {[...new Set([...CAPTION_BUDGET_DAILY_SHARES, share])].map((s) => (
                    <option key={String(s)} value={s === null ? 'none' : String(s)}>{shareLabel(s)}</option>
                  ))}
                </Select>
                <span className={hint}>{t('captionSettings.dailyShareHint')}</span>
                {src('budgetDailyShare', defaults ? (defaults.budgetDailyShare === null ? t('captionSettings.shareNone') : t('captionSettings.shareN', { n: defaults.budgetDailyShare })) : undefined)}
                {fieldError('budgetDailyShare')}
              </div>
            </div>
            <dl className="mt-5 grid gap-3 sm:grid-cols-3" data-testid="caption-budget-stats">
              <div className="rounded border border-border p-3">
                <dt className="text-sm text-fg-muted">{t('captionSettings.todayAllowance')}</dt>
                <dd className="text-lg font-semibold text-fg tabular-nums" data-testid="caption-budget-allowance">{usd(todayAllowance)}</dd>
                <dd className="text-xs text-fg-muted">
                  {fillNodes(view.settings.budgetDailyShare === null ? t('captionSettings.resetsMonth') : t('captionSettings.resetsDay'), {
                    time: <LocalTime value={view.settings.budgetDailyShare === null ? nextUtcMonth() : nextUtcMidnight()} withTime />,
                  })}
                </dd>
              </div>
              <div className="rounded border border-border p-3">
                <dt className="text-sm text-fg-muted">{t('captionSettings.spentToday')}</dt>
                <dd className="text-lg font-semibold text-fg tabular-nums" data-testid="caption-budget-today">{spend ? usd(spend.captions.todayUsd, 4) : '—'}</dd>
              </div>
              <div className="rounded border border-border p-3">
                <dt className="text-sm text-fg-muted">{t('captionSettings.spentMonth')}</dt>
                <dd className="text-lg font-semibold text-fg tabular-nums" data-testid="caption-budget-month">
                  {spend ? t('captionSettings.ofBudget', { spent: usd(spend.captions.monthUsd, 2), budget: usd(view.settings.monthlyBudgetUsd, 0) }) : '—'}
                </dd>
              </div>
            </dl>
            {!spend && <p className="mt-2 text-sm text-fg-muted">{t('captionSettings.spendUnavailable')}</p>}
            <p className="mt-4 text-sm text-fg" data-testid="caption-budget-waiting" data-count={waiting?.total ?? 0}>
              {waiting && waiting.total > 0 ? (
                <>
                  {fillNodes(t('captionSettings.waitingSome', { count: waiting.total, translate: waiting.translate, transcribe: waiting.total - waiting.translate }), {
                    since: waiting.oldest ? <LocalTime value={waiting.oldest} withTime /> : '—',
                  })}{' '}
                  <Link href={waitingHref} className="text-accent underline underline-offset-2 hover:no-underline" data-testid="caption-budget-waiting-link">{t('captionSettings.waitingOpen')}</Link>
                </>
              ) : (
                <>
                  {t('captionSettings.waitingNone')}{' '}
                  <Link href={waitingHref} className="text-accent underline underline-offset-2 hover:no-underline" data-testid="caption-budget-waiting-link">{t('captionSettings.waitingOpenEmpty')}</Link>
                </>
              )}
            </p>
            <p className="mt-1 text-sm text-fg-muted">{t('captionSettings.budgetOrder')}</p>
            {failed > 0 && (
              <p className="mt-3 text-sm text-fg" data-testid="caption-budget-failed" data-count={failed}>
                {t('captionSettings.failedSome', { count: failed })}{' '}
                <Link href={failedHref} className="text-accent underline underline-offset-2 hover:no-underline" data-testid="caption-budget-failed-link">{t('captionSettings.failedOpen')}</Link>
              </p>
            )}
            <RelatedSettings settingId="caption-budget" className="mt-5 border-t border-border pt-4" />
          </HelpCard>

          {/* Transcription */}
          <HelpCard help="captions.transcription" id={settingAnchorId('caption-transcription')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-transcription`}>
            <h2 id={`${ids}-transcription`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.transcriptionTitle')}</h2>
            <p className="text-sm text-fg-muted mb-4">{t('captionSettings.transcriptionHint')}</p>
            <FeatureStatusLine featureKey="captionsTranscribe" item={features.captionsTranscribe} className="mb-4" />
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor={`${ids}-asr`}>{t('captionSettings.asrModel')}</label>
                <Select id={`${ids}-asr`} className={`${fieldClass} mt-1 w-full`} value={form.model} onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))} data-testid="transcription-model">
                  {CAPTION_ASR_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </Select>
                <span className={hint} data-testid="transcription-model-price">
                  <code dir="ltr" className="text-xs">{form.model}</code>
                  {asr ? ` · ${t('captionSettings.perAudioMinute', { price: usd(asr.usdPerAudioMinute, 6) })}` : ''}
                </span>
                {src('model')}
                {fieldError('model')}
              </div>
              <div>
                <label className={label} htmlFor={`${ids}-src-lang`}>{t('captionSettings.sourceLanguage')}</label>
                <Select id={`${ids}-src-lang`} className={`${fieldClass} mt-1 w-full`} value={form.transcription.sourceLanguage} onChange={(e) => setTranscription({ sourceLanguage: e.target.value })} data-testid="transcription-source-language">
                  <option value="auto">{t('captionSettings.sourceAuto')}</option>
                  {CAPTION_LANGUAGE_CODES.map((c) => (
                    <option key={c} value={c}>{t('captionSettings.sourceFixed', { language: languageName(c, locale) })}</option>
                  ))}
                </Select>
                <span className={hint}>{t('captionSettings.sourceLanguageHint')}</span>
                {src('transcription.sourceLanguage')}
                {fieldError('transcription.sourceLanguage')}
              </div>
            </div>
            <div className="mt-6 border-t border-border pt-4">
              <label className="flex items-start gap-2">
                <input type="checkbox" className={checkbox} checked={form.transcription.autoTranscribe} onChange={(e) => setTranscription({ autoTranscribe: e.target.checked })} aria-describedby={`${ids}-auto-hint`} data-testid="transcription-auto" />
                <span>
                  <span className="block text-fg">{t('captionSettings.autoTranscribe')}</span>
                  <span id={`${ids}-auto-hint`} className="block text-sm text-fg-muted">{t('captionSettings.autoTranscribeHint')}</span>
                </span>
              </label>
              {src('transcription.autoTranscribe')}
              <div className="mt-3">
                <label className={label} htmlFor={`${ids}-max-min`}>{t('captionSettings.maxVideoMinutes')}</label>
                <NumberField id={`${ids}-max-min`} min={CAPTION_AUTO_MAX_VIDEO_MINUTES_BOUNDS.min} max={CAPTION_AUTO_MAX_VIDEO_MINUTES_BOUNDS.max} step={1} className={`${fieldClass} mt-1 w-40`} value={form.transcription.maxVideoMinutes} onChange={(e) => setTranscription({ maxVideoMinutes: Math.round(Number(parseDigits(e.target.value))) })} data-testid="transcription-max-minutes" />
                <span className={hint}>{t('captionSettings.maxVideoMinutesHint')}</span>
                {src('transcription.maxVideoMinutes')}
                {fieldError('transcription.maxVideoMinutes')}
              </div>
            </div>
            <dl className="mt-6 grid gap-x-6 gap-y-2 border-t border-border pt-4 text-sm sm:grid-cols-2" data-testid="transcription-fixed">
              <div>
                <dt className="text-fg-muted">{t('captionSettings.chunk')}</dt>
                <dd className="text-fg">{t('captionSettings.chunkValue', { n: CAPTION_AUDIO_CHUNK_MINUTES })}</dd>
                <dd className="text-xs text-fg-muted">{t('captionSettings.sourceCode')}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">{t('captionSettings.maxLength')}</dt>
                <dd className="text-fg">{t('captionSettings.maxLengthValue', { n: CAPTION_MAX_VIDEO_HOURS })}</dd>
                <dd className="text-xs text-fg-muted">{t('captionSettings.sourceCode')}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">{t('captionSettings.attempts')}</dt>
                <dd className="text-fg">{t('captionSettings.attemptsValue', { n: CAPTION_JOB_ATTEMPTS })}</dd>
                <dd className="text-xs text-fg-muted">{t('captionSettings.sourceCode')}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">{t('captionSettings.creatorMinutes')}</dt>
                <dd className="text-fg">{t('captionSettings.creatorMinutesValue')}</dd>
              </div>
            </dl>
            <RelatedSettings settingId="caption-transcription" className="mt-5 border-t border-border pt-4" />
          </HelpCard>

          {/* Translation */}
          <HelpCard help="captions.translation" id={settingAnchorId('caption-translation')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-translation`}>
            <h2 id={`${ids}-translation`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.translationTitle')}</h2>
            <p className="text-sm text-fg-muted mb-4">{t('captionSettings.translationHint')}</p>
            <FeatureStatusLine featureKey="captionsTranslate" item={features.captionsTranslate} className="mb-4" />
            <div>
              <h3 className="text-base font-semibold text-fg">{t('captionSettings.languagesTitle')}</h3>
              <p className="text-sm text-fg-muted mb-3">{t('captionSettings.languagesHint', { auto: autoCount, total: form.translation.languages.length })}</p>
              <TargetLanguages value={form.translation.languages} onChange={(languages) => setTranslation({ languages })} disabled={!canManage || busy} />
              {src('translation.languages')}
              {fieldError('translation.languages')}
            </div>
            <div className="mt-5">
              <label className={label} htmlFor={`${ids}-cap`}>{t('captionSettings.languageCap')}</label>
              <NumberField id={`${ids}-cap`} min={CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS.min} max={CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS.max} step={1} className={`${fieldClass} mt-1 w-32`} value={form.translation.maxLanguagesPerVideo} onChange={(e) => setTranslation({ maxLanguagesPerVideo: Math.round(Number(parseDigits(e.target.value))) })} data-testid="translation-language-cap" />
              <span className={hint}>{t('captionSettings.languageCapHint', { n: form.translation.maxLanguagesPerVideo })}</span>
              {src('translation.maxLanguagesPerVideo')}
              {fieldError('translation.maxLanguagesPerVideo')}
            </div>
            <div className="mt-6 grid gap-4 border-t border-border pt-4 sm:grid-cols-2">
              {(['model', 'fallbackModel'] as const).map((key) => {
                const chosen = CAPTION_TRANSLATE_MODEL_CHOICES.find((m) => m.id === form.translation[key]);
                return (
                  <div key={key}>
                    <label className={label} htmlFor={`${ids}-${key}`}>{t(key === 'model' ? 'captionSettings.model' : 'captionSettings.fallbackModel')}</label>
                    <Select id={`${ids}-${key}`} className={`${fieldClass} mt-1 w-full`} value={form.translation[key]} onChange={(e) => setTranslation({ [key]: e.target.value })} data-testid={`translation-${key}`}>
                      {CAPTION_TRANSLATE_MODEL_CHOICES.map((m) => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))}
                    </Select>
                    <span className={hint} data-testid={`translation-${key}-price`}>
                      <code dir="ltr" className="text-xs">{form.translation[key]}</code>
                      {chosen ? ` · ${t('captionSettings.perMTokens', { input: usd(chosen.usdPerMInput), output: usd(chosen.usdPerMOutput) })}` : ''}
                    </span>
                    {src(`translation.${key}`)}
                    {fieldError(`translation.${key}`)}
                  </div>
                );
              })}
            </div>
            <div className="mt-6 border-t border-border pt-4" id={settingAnchorId('caption-deepl')}>
              <label className="flex items-start gap-2">
                <input type="checkbox" className={checkbox} checked={form.translation.deepl} onChange={(e) => setTranslation({ deepl: e.target.checked })} aria-describedby={`${ids}-deepl-hint`} data-testid="translation-deepl" />
                <span>
                  <span className="block text-fg">{t('captionSettings.deepl')}</span>
                  <span className="block text-sm text-fg" data-testid="translation-deepl-price">{t('captionSettings.deeplPrice', { price: usd(DEEPL_USD_PER_M_CHARS) })}</span>
                  <span id={`${ids}-deepl-hint`} className="block text-sm text-fg-muted">
                    {deeplBound
                      ? t('captionSettings.deeplHint')
                      : fillNodes(t('captionSettings.deeplNoKey'), {
                          link: (
                            <a href={`#${DEEPL_KEY_ANCHOR}`} className={`${linkClass} underline`} data-testid="deepl-no-key-link">
                              {t('captionSettings.deeplKey.title')}
                            </a>
                          ),
                        })}
                  </span>
                </span>
              </label>
              {src('translation.deepl')}
              <p className="mt-2 text-sm text-fg" data-testid="translation-deepl-key" data-bound={String(deeplBound)}>
                {t(deeplBound ? 'captionSettings.deeplKeyBound' : 'captionSettings.deeplKeyMissing')}
                {view.deeplKeySource !== 'admin' && <SettingSource source={{ kind: 'environment', name: 'AI_KEY_DEEPL' }} />}
              </p>
              <label className={`mt-3 ${label}`} htmlFor={`${ids}-deepl-langs`}>{t('captionSettings.deeplLanguages')}</label>
              <input id={`${ids}-deepl-langs`} className={`${fieldClass} mt-1 w-full sm:w-96`} dir="ltr" value={deeplLanguages} onChange={(e) => setDeeplLanguages(e.target.value)} placeholder="en, fr, de" aria-describedby={`${ids}-deepl-langs-hint`} data-testid="translation-deepl-languages" />
              <p id={`${ids}-deepl-langs-hint`} className="text-sm text-fg-muted mt-1">{t('captionSettings.deeplLanguagesHint')}</p>
              {src('translation.deeplLanguages')}
              {fieldError('translation.deeplLanguages')}
              <RelatedSettings settingId="caption-deepl" compact className="mt-3" />
            </div>
            <RelatedSettings settingId="caption-translation" className="mt-5 border-t border-border pt-4" />
          </HelpCard>

          {/* Inline */}
          <HelpCard help="captions.inline" id={settingAnchorId('caption-inline')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-inline`}>
            <h2 id={`${ids}-inline`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.inlineTitle')}</h2>
            <p className="text-sm text-fg-muted mb-4">{t('captionSettings.inlineHint')}</p>
            <FeatureStatusLine featureKey="inlineTranslate" item={features.inlineTranslate} className="mb-4" />
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor={`${ids}-daily`}>{t('captionSettings.dailyItems')}</label>
                <NumberField id={`${ids}-daily`} min={0} max={INLINE_DAILY_ITEMS_MAX} step={1} className={`${fieldClass} mt-1 w-40`} value={form.inline.dailyItems} onChange={(e) => setInline({ dailyItems: Math.round(Number(parseDigits(e.target.value))) })} data-testid="inline-daily" />
                {src('inline.dailyItems')}
                {fieldError('inline.dailyItems')}
              </div>
              <div>
                <label className={label} htmlFor={`${ids}-inline-budget`}>{t('captionSettings.inlineBudget')}</label>
                <NumberField decimal id={`${ids}-inline-budget`} min={0} max={INLINE_MONTHLY_BUDGET_MAX_USD} step={1} className={`${fieldClass} mt-1 w-40`} value={form.inline.monthlyBudgetUsd} onChange={(e) => setInline({ monthlyBudgetUsd: Number(parseDigits(e.target.value)) })} data-testid="inline-budget" />
                <span className={hint} data-testid="inline-budget-stats">
                  {t('captionSettings.inlineSpend', {
                    allowance: usd(inlineAllowance),
                    today: spend ? usd(spend.inline.todayUsd, 4) : '—',
                    month: spend ? usd(spend.inline.monthUsd, 2) : '—',
                  })}
                </span>
                {src('inline.monthlyBudgetUsd', defaults ? t('captionSettings.amountPerMonth', { amount: usd(defaults.inline.monthlyBudgetUsd, 0) }) : undefined)}
                {fieldError('inline.monthlyBudgetUsd')}
              </div>
            </div>
            <div className="mt-6 space-y-2 border-t border-border pt-4">
              <FeatureStatusLine featureKey="viewerTranslatedTitles" item={features.viewerTranslatedTitles} />
              <FeatureStatusLine featureKey="viewerCaptionDownload" item={features.viewerCaptionDownload} />
            </div>
            <RelatedSettings settingId="caption-inline" className="mt-5 border-t border-border pt-4" />
          </HelpCard>
        </fieldset>

        {canManage ? (
          <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="caption-settings-save">
            {busy ? t('captionSettings.saving') : t('captionSettings.save')}
          </button>
        ) : (
          <p className="text-sm text-fg-muted" data-testid="caption-settings-read-only">{t('captionSettings.readOnly')}</p>
        )}
        {error && <ErrorAlert testId="caption-settings-error">{error}</ErrorAlert>}
        <p role="status" className="text-sm text-fg" data-testid="caption-settings-saved">{notice}</p>
      </form>

      <DeeplKeyPanel view={view.deeplKey} canManage={canManageDeeplKey} />

      <QuranEditions editions={view.editions} canManage={canManage} />

      <HelpCard help="captions.usage" className={`${cardClass} min-w-0`} aria-labelledby={`${ids}-usage`}>
        <h2 id={`${ids}-usage`} className="text-lg font-semibold text-fg mb-4">{t('captionSettings.usageTitle')}</h2>
        <div className="relative overflow-x-auto">
          <table className="w-full text-sm" data-testid="translation-usage">
            <thead>
              <tr className="text-start text-fg-muted">
                <th scope="col" className="text-start py-2 pe-4 font-medium">{t('captionSettings.usageKind')}</th>
                <th scope="col" className="text-start py-2 pe-4 font-medium">{t('captionSettings.usageRequests')}</th>
                <th scope="col" className="text-start py-2 pe-4 font-medium">{t('captionSettings.usageTexts')}</th>
                <th scope="col" className="text-start py-2 font-medium">{t('captionSettings.usageCached')}</th>
              </tr>
            </thead>
            <tbody>
              {(['inline', 'viewer', 'caption'] as const).map((kind) => {
                const row = usage(kind);
                return (
                  <tr key={kind} className="border-t border-border">
                    <th scope="row" className="text-start py-2 pe-4 font-normal text-fg">{t(`captionSettings.kind_${kind}`)}</th>
                    <td className="py-2 pe-4 text-fg"><CellValue value={n(row?.requests ?? 0)} /></td>
                    <td className="py-2 pe-4 text-fg"><CellValue value={n(row?.items ?? 0)} /></td>
                    <td className="py-2 text-fg"><CellValue value={n(row?.cached ?? 0)} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </HelpCard>

      <HelpCard help="captions.history" className={`${cardClass} min-w-0`} aria-labelledby={`${ids}-history`}>
        <h2 id={`${ids}-history`} className="text-lg font-semibold text-fg mb-2">{t('captionSettings.historyTitle')}</h2>
        {view.audit.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('captionSettings.historyEmpty')}</p>
        ) : (
          <ul className="space-y-2 text-sm text-fg-muted" data-testid="caption-settings-history">
            {view.audit.map((a) => {
              const changes = (a.details as { changes?: Array<{ path: string }> } | undefined)?.changes;
              return (
                <li key={a.id}>
                  {fillNodes(t('captionSettings.historyEntry'), { date: <LocalTime value={a.createdAt} withTime />, actor: <UserName id={a.actorId} showEmail={false} /> })}
                  {changes?.length ? (
                    <span className="block text-xs" dir="ltr">
                      <code>{changes.map((c) => c.path).join(', ')}</code>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </HelpCard>
    </div>
  );
}

/** The platform's Quran Foundation edition per language: translated caption tracks show it unless a channel picked its own. */
function QuranEditions({ editions, canManage }: { editions: View['editions']; canManage: boolean }) {
  const { t } = useLanguage();
  const router = useRouter();
  const ids = useId();
  const [language, setLanguage] = useState('');
  const [choices, setChoices] = useState<Array<{ id: number; name: string }> | null>(null);
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function load(lang: string) {
    setError(null);
    setNotice(null);
    setChoices(null);
    setChoice(null);
    if (!LANG.test(lang) || lang === 'ar') {
      setError(t('captionSettings.quranLanguageInvalid'));
      return;
    }
    setBusy(true);
    try {
      const result = await listQuranEditions(lang);
      if (!result.ok) {
        setError(result.status === 409 ? t('captionSettings.quranUnavailable') : t('captionSettings.saveFailed'));
        return;
      }
      setChoices(result.data.editions);
      setChoice(editions.find((e) => e.language === lang)?.id ?? result.data.editions[0]?.id ?? null);
    } finally {
      setBusy(false);
    }
  }

  async function run(action: () => Promise<{ ok: boolean; status?: number }>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (!result.ok) {
        setError(result.status === 409 ? t('captionSettings.quranUnavailable') : t('captionSettings.saveFailed'));
        return;
      }
      setNotice(t('captionSettings.saved'));
      setChoices(null);
      router.refresh();
    } catch (e) {
      logger.error('[caption-settings] Quran edition change failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('captionSettings.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard help="captions.quran" id="quran" className={`${cardClass} min-w-0`} aria-labelledby={`${ids}-quran`} data-testid="quran-editions">
      <h2 id={`${ids}-quran`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.quranTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4">{t('captionSettings.quranHint')}</p>
      <ul className="divide-y divide-border mb-4">
        {editions.map((e) => (
          <li key={e.language} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2" data-testid={`quran-edition-${e.language}`}>
            <span className="font-mono text-fg w-10" dir="ltr">{e.language}</span>
            <span className="text-fg flex-1 min-w-40">{e.name}</span>
            <span className="text-xs text-fg-muted">{t(e.source === 'platform' ? 'captionSettings.quranPlatform' : 'captionSettings.quranDefault')}</span>
            {canManage && e.source === 'platform' && (
              <button type="button" className={`${secondaryButtonClass} !py-1 !px-3 text-sm`} disabled={busy} onClick={() => run(() => resetQuranEdition(e.language))} data-testid={`quran-reset-${e.language}`}>
                {t('captionSettings.quranReset')}
              </button>
            )}
          </li>
        ))}
      </ul>
      {canManage && (
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-sm font-medium text-fg" htmlFor={`${ids}-lang`}>{t('captionSettings.quranLanguage')}</label>
            <input id={`${ids}-lang`} className={`${fieldClass} mt-1 w-28`} dir="ltr" value={language} onChange={(e) => setLanguage(e.target.value.trim().toLowerCase())} placeholder="en" data-testid="quran-language" />
          </div>
          <button type="button" className={secondaryButtonClass} disabled={busy || !language} onClick={() => load(language)} data-testid="quran-load">
            {t('captionSettings.quranLoad')}
          </button>
          {choices && (
            <>
              <div className="min-w-60">
                <label className="block text-sm font-medium text-fg" htmlFor={`${ids}-edition`}>{t('captionSettings.quranEdition')}</label>
                <Select id={`${ids}-edition`} className={`${fieldClass} mt-1 w-full`} value={choice ?? ''} onChange={(e) => setChoice(Number(e.target.value))} data-testid="quran-edition-select">
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </Select>
              </div>
              <button type="button" className={primaryButtonClass} disabled={busy || choice === null} onClick={() => choice !== null && run(() => setQuranEdition(language, choice))} data-testid="quran-save">
                {t('captionSettings.quranSave')}
              </button>
            </>
          )}
        </div>
      )}
      {error && <div className="mt-3"><ErrorAlert testId="quran-error">{error}</ErrorAlert></div>}
      <p role="status" className="text-sm text-fg mt-2">{notice}</p>
    </HelpCard>
  );
}
