'use client';

import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { FailedNote } from '@/components/audit/FailedNote';
import Link from '@/components/AppLink';
import { usePathname, useRouter } from 'next/navigation';
import {
  CAPTION_ASR_MODELS,
  CAPTION_AUDIO_CHUNK_MINUTES,
  CAPTION_AUTO_MAX_VIDEO_MINUTES_MIN,
  CAPTION_BUDGET_DAILY_SHARES,
  CAPTION_JOB_ATTEMPTS,
  CAPTION_LANGUAGE_CODES,
  CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS,
  CAPTION_MONTHLY_BUDGET_MAX_USD,
  CAPTION_PERSON_RESERVE_SHARE,
  CAPTION_TRANSLATE_MODEL_CHOICES,
  DEEPL_USD_PER_M_CHARS,
  INLINE_DAILY_ITEMS_MAX,
  INLINE_MONTHLY_BUDGET_MAX_USD,
  dailyAllowanceUsd,
  formatPercent,
  parseDigits,
  type CaptionSettingPath,
  type DeeplKeyView,
} from '@al-ummah/shared-types';
import { getCaptionResumeRun, listQuranEditions, resetQuranEdition, saveCaptionSettings, setQuranEdition, type CaptionResumeResult, type CaptionSettings, type CaptionSettingsView as View } from '@/lib/api/captions';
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

/** The limit the field starts at when an admin turns automatic transcription's length limit on. */
const AUTO_LIMIT_START_MINUTES = 180;
import { TargetLanguages, languageName } from './TargetLanguages';
import { DeeplKeyPanel } from './DeeplKeyPanel';
import { PageTabMarksContext, type PageTabMarks } from '@/components/PageTabs';
import { TabMark } from '@/components/TabMark';
import { CAPTION_FORM_TABS, captionTabHref, changedTabs, errorTabToShow, parseDeeplLanguages, tabsWithProblems, type CaptionTab } from '@/app/(protected)/captions-settings/tabs';

import { HelpCard } from '@/components/help/HelpCard';
import { CellValue } from '@/components/list/Cell';
import { CompactCount, Money } from '@/components/ExactNumber';
const checkbox = 'mt-1 h-4 w-4 shrink-0 accent-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const LANG = /^[a-z]{2,3}$/;
const label = 'block text-sm font-medium text-fg';
const hint = 'mt-1 block text-sm text-fg-muted';

/** The next UTC midnight: when the daily share resets. */
const nextUtcMidnight = (now = Date.now()) => new Date((Math.floor(now / 86_400_000) + 1) * 86_400_000).toISOString();
/** The next 1st of the month, 00:00 UTC: when the monthly cap resets. */
const nextUtcMonth = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();

interface CaptionSettingsContext {
  view: View;
  canManage: boolean;
  canManageDeeplKey: boolean;
  features: FeatureStates;
  form: CaptionSettings;
  setForm: React.Dispatch<React.SetStateAction<CaptionSettings>>;
  deeplLanguages: string;
  setDeeplLanguages: (value: string) => void;
  busy: boolean;
  error: string | null;
  fieldErrors: Partial<Record<CaptionSettingPath, string>>;
  notice: string | null;
  /** A save that added budget: the wake of the waiting jobs, as far as it got (shown in place of "Saved.") */
  resume: ResumeNotice | null;
  /** The form tabs with edits not saved yet, in tab order */
  unsaved: CaptionTab[];
  /** Set by a save with field errors to the tab it opened: that tab focuses its first marked field once */
  focusProblemOn: CaptionTab | null;
  clearFocusProblem: () => void;
  save: (event: React.FormEvent, tab: CaptionTab) => Promise<void>;
}

const Context = createContext<CaptionSettingsContext | null>(null);

/** How often the save notice re-reads the wake, and for how long, before it points at Captions jobs instead */
export const RESUME_POLL_MS = 2_000;
export const RESUME_POLL_TRIES = 20;

/**
 * The save notice when the save added budget and jobs wait for it. The wake runs in the processor a page
 * at a time while the budget lasts, so the notice says what its first round did, read from its record
 * ("20 started, 712 still waiting for budget"), never the count that merely waited.
 */
export type ResumeNotice =
  | { kind: 'starting' }
  | { kind: 'ran'; started: number; stillWaiting: number }
  /** The first round has not reported within the polling time: Captions jobs shows it */
  | { kind: 'slow' }
  | { kind: 'failed' };

/** What the save's answer means for the notice: null is plain "Saved." */
export function resumeNoticeAfterSave(resume: CaptionResumeResult | undefined): ResumeNotice | null {
  if (!resume || resume.waiting <= 0) return null;
  return resume.queued && resume.id ? { kind: 'starting' } : { kind: 'failed' };
}

/** What a read of the wake's record means for the notice: still 'starting' until its first round ran. */
export function resumeNoticeFromRun(run: { state: string; started: number; stillWaiting: number | null } | null | undefined): ResumeNotice {
  if (!run) return { kind: 'starting' };
  if (run.state === 'failed') return { kind: 'failed' };
  if (run.state === 'queued' || run.stillWaiting === null) return { kind: 'starting' };
  return { kind: 'ran', started: run.started, stillWaiting: run.stillWaiting };
}

const WAITING_JOBS_HREF = '/operations/caption-jobs?filter=waiting_budget';

/** The notice's words (and the filtered Captions jobs link once there is something to look at). */
export function ResumeNoticeText({ resume }: { resume: ResumeNotice }) {
  const { t } = useLanguage();
  const open = (
    <>
      {' '}
      <Link href={WAITING_JOBS_HREF} className="text-accent underline underline-offset-2 hover:no-underline" data-testid="caption-settings-resume-link">
        {t('captionSettings.savedResumeOpen')}
      </Link>
    </>
  );
  if (resume.kind === 'starting') return <span data-resume="starting">{t('captionSettings.savedResuming')}</span>;
  if (resume.kind === 'failed') return <span data-resume="failed">{t('captionSettings.savedResumeFailed')}</span>;
  if (resume.kind === 'slow') return <span data-resume="slow">{t('captionSettings.savedResumeSlow')}{open}</span>;
  return (
    <span data-resume="ran" data-started={resume.started} data-still-waiting={resume.stillWaiting}>
      {resume.stillWaiting > 0
        ? fillNodes(t('captionSettings.savedResumed'), { started: <CompactCount value={resume.started} />, left: <CompactCount value={resume.stillWaiting} /> })
        : fillNodes(t('captionSettings.savedResumedAll'), { started: <CompactCount value={resume.started} /> })}
      {open}
    </span>
  );
}

function useCaptionSettings(): CaptionSettingsContext {
  const value = useContext(Context);
  if (!value) throw new Error('[caption-settings] A tab rendered outside CaptionSettingsProvider');
  return value;
}

/**
 * Captions & translation, split into tabs (owner 2026-12-20): the settings form's one draft, kept in the area's layout
 * so moving between tabs (each its own route) keeps every edit. One Save, on any form tab, saves the whole draft; a tab
 * with unsaved edits carries a dot and one with a value to fix a red "!" (the shared TabMark, as on Mobile apps). Every
 * admin reads it; creators:manage changes it (audited in admin-api).
 */
export function CaptionSettingsProvider({ view, canManage, features = {}, canManageDeeplKey = false, children }: { view: View; canManage: boolean; features?: FeatureStates; canManageDeeplKey?: boolean; children?: ReactNode }) {
  const { t } = useLanguage();
  const router = useRouter();
  const pathname = usePathname();
  const [form, setForm] = useState<CaptionSettings>(view.settings);
  const [deeplLanguages, setDeeplLanguages] = useState(view.settings.translation.deeplLanguages.join(', '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<CaptionSettingPath, string>>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [resume, setResume] = useState<ResumeNotice | null>(null);
  const [resumeId, setResumeId] = useState<string | null>(null);
  const [focusProblemOn, setFocusProblemOn] = useState<CaptionTab | null>(null);

  // "Saved." belongs to the tab it was said on; an error stays, since it is about the draft every tab shares
  useEffect(() => {
    setNotice(null);
    setResume(null);
    setResumeId(null);
  }, [pathname]);

  // The wake runs in the processor: read its record until its first round reported, then say what it did
  useEffect(() => {
    if (!resumeId) return;
    let cancelled = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      tries++;
      const result = await getCaptionResumeRun(resumeId).catch(() => null);
      if (cancelled) return;
      const next = resumeNoticeFromRun(result?.ok ? result.data : null);
      if (next.kind !== 'starting') {
        setResume(next);
        return;
      }
      if (tries >= RESUME_POLL_TRIES) {
        logger.warn('[caption-settings] The wake of waiting jobs did not report in time', { resumeId, tries });
        setResume({ kind: 'slow' });
        return;
      }
      timer = setTimeout(poll, RESUME_POLL_MS);
    };
    timer = setTimeout(poll, RESUME_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [resumeId]);

  const unsaved = useMemo(() => changedTabs(view.settings, form, deeplLanguages), [view.settings, form, deeplLanguages]);
  const problems = useMemo(() => tabsWithProblems(Object.keys(fieldErrors)), [fieldErrors]);

  async function save(event: React.FormEvent, tab: CaptionTab) {
    event.preventDefault();
    if (!canManage) return;
    const languages = parseDeeplLanguages(deeplLanguages);
    if (languages.some((l) => !LANG.test(l))) {
      setFieldErrors({ 'translation.deeplLanguages': 'unsupported_language' });
      setError(t('captionSettings.invalidLanguages'));
      showProblem(tab, ['translation.deeplLanguages']);
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    setNotice(null);
    setResume(null);
    setResumeId(null);
    try {
      const result = await saveCaptionSettings({ ...form, translation: { ...form.translation, deeplLanguages: languages } });
      if (!result.ok) {
        logger.warn('[caption-settings] Save failed', { status: result.status, code: result.code });
        const fields = (result.fields ?? {}) as Partial<Record<CaptionSettingPath, string>>;
        setFieldErrors(fields);
        setError(result.status === 403 ? t('captionSettings.forbidden') : result.status === 400 ? t('captionSettings.invalid') : t('captionSettings.saveFailed'));
        showProblem(tab, Object.keys(fields));
        return;
      }
      const started = resumeNoticeAfterSave(result.data?.resume);
      if (started) {
        setResume(started);
        if (started.kind === 'starting') setResumeId(result.data!.resume!.id);
      } else {
        setNotice(t('captionSettings.saved'));
      }
      router.refresh();
    } catch (e) {
      logger.error('[caption-settings] Save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('captionSettings.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  /** A field to fix may be on another tab: open it (the current tab first, when it has one) and focus the field */
  function showProblem(current: CaptionTab, paths: string[]) {
    const target = errorTabToShow(current, paths);
    if (!target) return;
    logger.debug('[caption-settings] Save blocked by a field', { tabs: tabsWithProblems(paths), target });
    setFocusProblemOn(target);
    if (target !== current) router.push(captionTabHref(target));
  }

  const markOf = (id: string) => (problems.includes(id as CaptionTab) ? 'problem' : unsaved.includes(id as CaptionTab) ? 'unsaved' : null);
  const marks: PageTabMarks = {
    extra: (id) => <TabMark mark={markOf(id)} id={id} testIdPrefix="caption-settings" problemLabel={t('captionSettings.tabProblem')} unsavedLabel={t('captionSettings.tabUnsaved')} />,
    extraKey: (id) => markOf(id) ?? '',
    moreExtra: (ids) => (
      <TabMark mark={ids.some((id) => markOf(id) === 'problem') ? 'problem' : ids.some((id) => markOf(id) === 'unsaved') ? 'unsaved' : null} id="more" testIdPrefix="caption-settings" problemLabel={t('captionSettings.tabProblem')} unsavedLabel={t('captionSettings.tabUnsaved')} />
    ),
  };

  const value: CaptionSettingsContext = {
    view,
    canManage,
    canManageDeeplKey,
    features,
    form,
    setForm,
    deeplLanguages,
    setDeeplLanguages,
    busy,
    error,
    fieldErrors,
    notice,
    resume,
    unsaved,
    focusProblemOn,
    clearFocusProblem: () => setFocusProblemOn(null),
    save,
  };
  return (
    <Context.Provider value={value}>
      <PageTabMarksContext.Provider value={marks}>{children}</PageTabMarksContext.Provider>
    </Context.Provider>
  );
}

/** The shared helpers of the section cards: money, numbers, a value's source and a field's error */
function useSectionKit() {
  const { t, locale } = useLanguage();
  const ctx = useCaptionSettings();
  const ids = useId();
  // Every amount on these tabs is the shared Money: two decimals ($2.00, $1.27), the exact amount in its tooltip
  const usd = (value: number) => <Money value={value} />;
  const n = (value: number) => formatNumber(value, locale);
  const src = (path: CaptionSettingPath, defaultValue?: React.ReactNode) => <SettingSource source={ctx.view.sources?.[path]} testId={`source-${path}`} defaultValue={defaultValue} />;
  const fieldError = (path: CaptionSettingPath) =>
    ctx.fieldErrors[path] ? (
      <span className="mt-1 block text-sm text-danger-fg" role="alert" data-field-error={path} data-testid={`error-${path}`}>
        {t(`captionSettings.err_${ctx.fieldErrors[path]}` as MessageKey)}
      </span>
    ) : null;
  const setTranscription = (patch: Partial<CaptionSettings['transcription']>) => ctx.setForm((f) => ({ ...f, transcription: { ...f.transcription, ...patch } }));
  const setTranslation = (patch: Partial<CaptionSettings['translation']>) => ctx.setForm((f) => ({ ...f, translation: { ...f.translation, ...patch } }));
  const setInline = (patch: Partial<CaptionSettings['inline']>) => ctx.setForm((f) => ({ ...f, inline: { ...f.inline, ...patch } }));
  return { t, locale, ids, usd, n, src, fieldError, setTranscription, setTranslation, setInline, ...ctx, setForm: ctx.setForm, defaults: ctx.view.defaults };
}

/**
 * One tab of Captions & translation (its own route, under the area's layout and its CaptionSettingsProvider). The form
 * tabs share the draft and its Save, which ends the tab: nothing renders below it (owner 2026-12-20, checked by
 * test/support/save-ends-page.ts). Quran editions and the DeepL key (its own tab) save on their own, as before.
 */
export function CaptionSettingsTab({ tab }: { tab: CaptionTab }) {
  const ctx = useCaptionSettings();
  const panelRef = useRef<HTMLDivElement>(null);
  const { focusProblemOn, clearFocusProblem } = ctx;

  // A save sent the admin here to fix a field: its control takes the focus once
  useEffect(() => {
    if (focusProblemOn !== tab) return;
    const marked = panelRef.current?.querySelector<HTMLElement>('[data-field-error]');
    if (!marked) return;
    clearFocusProblem();
    const control = marked.parentElement?.querySelector<HTMLElement>('input, select, textarea, button');
    (control ?? marked).focus();
  }, [focusProblemOn, tab, clearFocusProblem, ctx.fieldErrors]);

  const sections: Record<CaptionTab, ReactNode> = {
    budget: <BudgetSection />,
    transcription: <TranscriptionSection />,
    translation: <TranslationSection />,
    'deepl-key': <DeeplKeyPanel view={ctx.view.deeplKey} canManage={ctx.canManageDeeplKey} />,
    titles: <TitlesSection />,
    quran: <QuranEditions editions={ctx.view.editions} canManage={ctx.canManage} />,
    history: <HistorySection />,
  };
  return (
    <div ref={panelRef} className="space-y-6" data-testid="caption-settings" data-tab={tab} data-unsaved-changes={ctx.unsaved.length > 0}>
      {/* A page ends at its Save (owner 2026-12-20): the read-only usage table goes above the budget form */}
      {tab === 'budget' && <UsageSection />}
      {CAPTION_FORM_TABS.includes(tab) ? (
        <form onSubmit={(event) => ctx.save(event, tab)} className="space-y-6" noValidate>
          <fieldset disabled={!ctx.canManage || ctx.busy} className="min-w-0 space-y-6">
            {sections[tab]}
          </fieldset>
          <SaveBar tab={tab} />
        </form>
      ) : (
        sections[tab]
      )}
    </div>
  );
}

/** Save (the whole draft, every tab's edits), or why this admin cannot; the save's error and its "Saved." */
function SaveBar({ tab }: { tab: CaptionTab }) {
  const { t } = useLanguage();
  const { canManage, busy, error, notice, resume, unsaved } = useCaptionSettings();
  const elsewhere = unsaved.some((u) => u !== tab);
  return (
    <div className="space-y-3" data-save-bar="">
      {canManage ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="caption-settings-save">
            {busy ? t('captionSettings.saving') : t('captionSettings.save')}
          </button>
          {elsewhere && <p className="text-sm text-fg-muted" data-testid="caption-settings-saves-other-tabs">{t('captionSettings.savesOtherTabs')}</p>}
        </div>
      ) : (
        <p className="text-sm text-fg-muted" data-testid="caption-settings-read-only">{t('captionSettings.readOnly')}</p>
      )}
      {error && <ErrorAlert testId="caption-settings-error">{error}</ErrorAlert>}
      <p role="status" className="text-sm text-fg [text-wrap:pretty]" data-testid="caption-settings-saved">
        {resume ? <ResumeNoticeText resume={resume} /> : notice}
      </p>
    </div>
  );
}

function BudgetSection() {
  const { t, locale, ids, usd, src, fieldError, form, setForm, view, defaults } = useSectionKit();
  const share = form.budgetDailyShare;
  const shareLabel = (s: number | null) => (s === null ? t('captionSettings.shareNone') : s === 30 ? t('captionSettings.shareDefault', { n: s }) : t('captionSettings.shareN', { n: s }));
  const budgetHeadline = share === null ? t('captionSettings.budgetHeadlineMonthly') : t('captionSettings.budgetHeadlineShare', { n: share });
  const todayAllowance = dailyAllowanceUsd(view.settings.monthlyBudgetUsd, view.settings.budgetDailyShare);
  const spend = view.spend;
  const waiting = view.waitingBudget;
  const waitingHref = '/operations/caption-jobs?filter=waiting_budget';
  const failed = view.failedJobs?.total ?? 0;
  const failedHref = '/operations/caption-jobs?filter=failed';
  return (
    <HelpCard help="captions.budget" id={settingAnchorId('caption-budget')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-budget`}>
      <h2 id={`${ids}-budget`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.budgetTitle')}</h2>
      <p className="text-base font-medium text-fg" data-testid="caption-budget-headline">{budgetHeadline}</p>
      <p className="text-sm text-fg-muted mb-4">{t('captionSettings.budgetHint')}</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <div data-setting="caption-budget.monthlyBudget">
          <label className={label} htmlFor={`${ids}-budget-usd`}>{t('captionSettings.monthlyBudget')}</label>
          <NumberField decimal id={`${ids}-budget-usd`} min={0} max={CAPTION_MONTHLY_BUDGET_MAX_USD} step={1} className={`${fieldClass} mt-1 w-40`} value={form.monthlyBudgetUsd} onChange={(e) => setForm((f) => ({ ...f, monthlyBudgetUsd: Number(parseDigits(e.target.value)) }))} data-testid="caption-budget" />
          {src('monthlyBudgetUsd', defaults ? fillNodes(t('captionSettings.amountPerMonth'), { amount: usd(defaults.monthlyBudgetUsd) }) : undefined)}
          {fieldError('monthlyBudgetUsd')}
        </div>
        <div data-setting="caption-budget.dailyShare">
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
          <dd className="text-lg font-semibold text-fg tabular-nums" data-testid="caption-budget-today">{spend ? usd(spend.captions.todayUsd) : '—'}</dd>
        </div>
        <div className="rounded border border-border p-3">
          <dt className="text-sm text-fg-muted">{t('captionSettings.spentMonth')}</dt>
          <dd className="text-lg font-semibold text-fg tabular-nums" data-testid="caption-budget-month">
            {spend ? fillNodes(t('captionSettings.ofBudget'), { spent: usd(spend.captions.monthUsd), budget: usd(view.settings.monthlyBudgetUsd) }) : '—'}
          </dd>
        </div>
      </dl>
      {!spend && <p className="mt-2 text-sm text-fg-muted">{t('captionSettings.spendUnavailable')}</p>}
      <p className="mt-4 text-sm text-fg" data-testid="caption-budget-waiting" data-count={waiting?.total ?? 0}>
        {waiting && waiting.total > 0 ? (
          <>
            {fillNodes(t('captionSettings.waitingSome'), {
              count: <CompactCount value={waiting.total} />,
              transcribe: <CompactCount value={waiting.total - waiting.translate} beforeNoun />,
              translate: <CompactCount value={waiting.translate} beforeNoun />,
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
      <p className="mt-1 text-sm text-fg-muted">{t('captionSettings.budgetOrder', { share: formatPercent(locale, 1 - CAPTION_PERSON_RESERVE_SHARE) })}</p>
      {failed > 0 && (
        <p className="mt-3 text-sm text-fg" data-testid="caption-budget-failed" data-count={failed}>
          {fillNodes(t('captionSettings.failedSome'), { count: <CompactCount value={failed} /> })}{' '}
          <Link href={failedHref} className="text-accent underline underline-offset-2 hover:no-underline" data-testid="caption-budget-failed-link">{t('captionSettings.failedOpen')}</Link>
        </p>
      )}
      <RelatedSettings settingId="caption-budget" className="mt-5 border-t border-border pt-4" />
    </HelpCard>

  );
}

function TranscriptionSection() {
  const { t, locale, ids, usd, src, fieldError, form, setForm, setTranscription, features } = useSectionKit();
  const asr = CAPTION_ASR_MODELS.find((m) => m.id === form.model);
  return (
    <HelpCard help="captions.transcription" id={settingAnchorId('caption-transcription')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-transcription`}>
      <h2 id={`${ids}-transcription`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.transcriptionTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4">{t('captionSettings.transcriptionHint')}</p>
      <FeatureStatusLine featureKey="captionsTranscribe" item={features.captionsTranscribe} className="mb-4" />
      <div className="grid gap-4 sm:grid-cols-2">
        <div data-setting="caption-transcription.model">
          <label className={label} htmlFor={`${ids}-asr`}>{t('captionSettings.asrModel')}</label>
          <Select id={`${ids}-asr`} className={`${fieldClass} mt-1 w-full`} value={form.model} onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))} data-testid="transcription-model">
            {CAPTION_ASR_MODELS.map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </Select>
          <span className={hint} data-testid="transcription-model-price">
            <code dir="ltr" className="text-xs">{form.model}</code>
            {asr ? <>{' · '}{fillNodes(t('captionSettings.perAudioHour'), { price: usd(asr.usdPerAudioMinute * 60) })}</> : null}
          </span>
          {src('model')}
          {fieldError('model')}
        </div>
        <div data-setting="caption-transcription.sourceLanguage">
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
        <label data-setting="caption-transcription.autoTranscribe" className="flex items-start gap-2">
          <input type="checkbox" className={checkbox} checked={form.transcription.autoTranscribe} onChange={(e) => setTranscription({ autoTranscribe: e.target.checked })} aria-describedby={`${ids}-auto-hint`} data-testid="transcription-auto" />
          <span>
            <span className="block text-fg">{t('captionSettings.autoTranscribe')}</span>
            <span id={`${ids}-auto-hint`} className="block text-sm text-fg-muted">{t('captionSettings.autoTranscribeHint')}</span>
          </span>
        </label>
        {src('transcription.autoTranscribe')}
        <div data-setting="caption-transcription.maxVideoMinutes" className="mt-3">
          <label data-setting="caption-transcription.anyLength" className="flex items-start gap-2">
            <input type="checkbox" className={checkbox} checked={form.transcription.maxVideoMinutes === null} onChange={(e) => setTranscription({ maxVideoMinutes: e.target.checked ? null : AUTO_LIMIT_START_MINUTES })} data-testid="transcription-max-minutes-none" />
            <span className="text-fg">{t('captionSettings.maxVideoMinutesNone')}</span>
          </label>
          {form.transcription.maxVideoMinutes !== null && (
            <>
              <label className={`${label} mt-2`} htmlFor={`${ids}-max-min`}>{t('captionSettings.maxVideoMinutes')}</label>
              <NumberField id={`${ids}-max-min`} min={CAPTION_AUTO_MAX_VIDEO_MINUTES_MIN} step={1} className={`${fieldClass} mt-1 w-40`} value={form.transcription.maxVideoMinutes} onChange={(e) => setTranscription({ maxVideoMinutes: Math.round(Number(parseDigits(e.target.value))) })} data-testid="transcription-max-minutes" />
            </>
          )}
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
          <dd className="text-fg">{t('captionSettings.maxLengthValue')}</dd>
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

  );
}

/**
 * What DeepL costs with the key that is set, so the card never contradicts the key card below it
 * (frame review 2026-12-20): a Free key (ending in ":fx") has a monthly character allowance and no
 * per-character price; a Pro key is billed per character; a key bound in the environment has no
 * known plan, so both are named. With no key the hint above already says so, and there is no line.
 * The plan links to the key card, which has the key's details.
 */
export function deeplPlanOf(bound: boolean, key: DeeplKeyView | null | undefined): 'none' | 'free' | 'pro' | 'unknown' {
  if (!bound && !key?.set) return 'none';
  if (key?.set && !key.unreadable && key.plan) return key.plan;
  return 'unknown';
}

function DeeplPlanLine({ bound }: { bound: boolean }) {
  const { t, usd, view } = useSectionKit();
  const key = view.deeplKey;
  const plan = deeplPlanOf(bound, key);
  if (plan === 'none') return null;
  const link = (
    <Link href={captionTabHref('deepl-key')} className={`${linkClass} underline`} data-testid="translation-deepl-key-link">
      {plan === 'unknown' ? t('captionSettings.deeplKey.title') : t(`captionSettings.deeplKey.plan.${plan}`)}
    </Link>
  );
  const allowance = plan === 'free' ? key?.test?.characterLimit ?? null : null;
  const text =
    plan === 'free'
      ? allowance !== null
        ? fillNodes(t('captionSettings.deeplPlanFree'), { link, allowance: <CompactCount value={allowance} /> })
        : fillNodes(t('captionSettings.deeplPlanFreeNoLimit'), { link })
      : plan === 'pro'
        ? fillNodes(t('captionSettings.deeplPlanPro'), { link, price: usd(DEEPL_USD_PER_M_CHARS) })
        : fillNodes(t('captionSettings.deeplPlanUnknown'), { link, price: usd(DEEPL_USD_PER_M_CHARS) });
  return (
    <p className="mt-2 text-sm text-fg" data-testid="translation-deepl-plan" data-plan={plan}>
      {text}
    </p>
  );
}

function TranslationSection() {
  const { t, ids, usd, src, fieldError, form, setTranslation, features, canManage, busy, view, deeplLanguages, setDeeplLanguages } = useSectionKit();
  const autoCount = form.translation.languages.filter((l) => l.auto).length;
  const deeplBound = view.environment ? view.environment.deeplKey === 'bound' : view.deeplKeyBound;
  return (
    <HelpCard help="captions.translation" id={settingAnchorId('caption-translation')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-translation`}>
      <h2 id={`${ids}-translation`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.translationTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4">{t('captionSettings.translationHint')}</p>
      <FeatureStatusLine featureKey="captionsTranslate" item={features.captionsTranslate} className="mb-4" />
      <div data-setting="caption-translation.languages">
        <h3 className="text-base font-semibold text-fg">{t('captionSettings.languagesTitle')}</h3>
        <p className="text-sm text-fg-muted mb-3">{t('captionSettings.languagesHint', { auto: autoCount, total: form.translation.languages.length })}</p>
        <TargetLanguages value={form.translation.languages} onChange={(languages) => setTranslation({ languages })} disabled={!canManage || busy} />
        {src('translation.languages')}
        {fieldError('translation.languages')}
      </div>
      <div data-setting="caption-translation.languageCap" className="mt-5">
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
            <div data-setting={`caption-translation.${key}`} key={key}>
              <label className={label} htmlFor={`${ids}-${key}`}>{t(key === 'model' ? 'captionSettings.model' : 'captionSettings.fallbackModel')}</label>
              <Select id={`${ids}-${key}`} className={`${fieldClass} mt-1 w-full`} value={form.translation[key]} onChange={(e) => setTranslation({ [key]: e.target.value })} data-testid={`translation-${key}`}>
                {CAPTION_TRANSLATE_MODEL_CHOICES.map((m) => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
              </Select>
              <span className={hint} data-testid={`translation-${key}-price`}>
                <code dir="ltr" className="text-xs">{form.translation[key]}</code>
                {chosen ? <>{' · '}{fillNodes(t('captionSettings.perMTokens'), { input: usd(chosen.usdPerMInput), output: usd(chosen.usdPerMOutput) })}</> : null}
              </span>
              {src(`translation.${key}`)}
              {fieldError(`translation.${key}`)}
            </div>
          );
        })}
      </div>
      <div className="mt-6 border-t border-border pt-4" id={settingAnchorId('caption-deepl')}>
        <label data-setting="caption-deepl.deepl" className="flex items-start gap-2">
          <input type="checkbox" className={checkbox} checked={form.translation.deepl} onChange={(e) => setTranslation({ deepl: e.target.checked })} aria-describedby={`${ids}-deepl-hint`} data-testid="translation-deepl" />
          <span>
            <span className="block text-fg">{t('captionSettings.deepl')}</span>
            <span id={`${ids}-deepl-hint`} className="block text-sm text-fg-muted">
              {deeplBound
                ? t('captionSettings.deeplHint')
                : fillNodes(t('captionSettings.deeplNoKey'), {
                    link: (
                      <Link href={captionTabHref('deepl-key')} className={`${linkClass} underline`} data-testid="deepl-no-key-link">
                        {t('captionSettings.deeplKey.title')}
                      </Link>
                    ),
                  })}
            </span>
          </span>
        </label>
        <DeeplPlanLine bound={deeplBound} />
        {src('translation.deepl')}
        <label className={`mt-3 ${label}`} htmlFor={`${ids}-deepl-langs`}>{t('captionSettings.deeplLanguages')}</label>
        <input data-setting="caption-deepl.deeplLanguages" id={`${ids}-deepl-langs`} className={`${fieldClass} mt-1 w-full sm:w-96`} dir="ltr" value={deeplLanguages} onChange={(e) => setDeeplLanguages(e.target.value)} placeholder="en, fr, de" aria-describedby={`${ids}-deepl-langs-hint`} data-testid="translation-deepl-languages" />
        <p id={`${ids}-deepl-langs-hint`} className="text-sm text-fg-muted mt-1">{t('captionSettings.deeplLanguagesHint')}</p>
        {src('translation.deeplLanguages')}
        {fieldError('translation.deeplLanguages')}
      </div>
      {/* One list for the card: its DeepL part's relations join the translation ones, each once */}
      <RelatedSettings settingId="caption-translation" alsoFor={['caption-deepl']} className="mt-5 border-t border-border pt-4" />
    </HelpCard>

  );
}

function TitlesSection() {
  const { t, ids, usd, src, fieldError, form, setInline, features, view, defaults } = useSectionKit();
  const spend = view.spend;
  const inlineAllowance = dailyAllowanceUsd(view.settings.inline.monthlyBudgetUsd, view.settings.budgetDailyShare);
  return (
    <HelpCard help="captions.inline" id={settingAnchorId('caption-inline')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-inline`}>
      <h2 id={`${ids}-inline`} className="text-lg font-semibold text-fg mb-1">{t('captionSettings.inlineTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4">{t('captionSettings.inlineHint')}</p>
      <FeatureStatusLine featureKey="inlineTranslate" item={features.inlineTranslate} className="mb-4" />
      <div className="grid gap-4 sm:grid-cols-2">
        <div data-setting="caption-inline.dailyItems">
          <label className={label} htmlFor={`${ids}-daily`}>{t('captionSettings.dailyItems')}</label>
          <NumberField id={`${ids}-daily`} min={0} max={INLINE_DAILY_ITEMS_MAX} step={1} className={`${fieldClass} mt-1 w-40`} value={form.inline.dailyItems} onChange={(e) => setInline({ dailyItems: Math.round(Number(parseDigits(e.target.value))) })} data-testid="inline-daily" />
          {src('inline.dailyItems')}
          {fieldError('inline.dailyItems')}
        </div>
        <div data-setting="caption-inline.inlineBudget">
          <label className={label} htmlFor={`${ids}-inline-budget`}>{t('captionSettings.inlineBudget')}</label>
          <NumberField decimal id={`${ids}-inline-budget`} min={0} max={INLINE_MONTHLY_BUDGET_MAX_USD} step={1} className={`${fieldClass} mt-1 w-40`} value={form.inline.monthlyBudgetUsd} onChange={(e) => setInline({ monthlyBudgetUsd: Number(parseDigits(e.target.value)) })} data-testid="inline-budget" />
          <span className={hint} data-testid="inline-budget-stats">
            {fillNodes(t('captionSettings.inlineSpend'), {
              allowance: usd(inlineAllowance),
              today: spend ? usd(spend.inline.todayUsd) : '—',
              month: spend ? usd(spend.inline.monthUsd) : '—',
            })}
          </span>
          {src('inline.monthlyBudgetUsd', defaults ? fillNodes(t('captionSettings.amountPerMonth'), { amount: usd(defaults.inline.monthlyBudgetUsd) }) : undefined)}
          {fieldError('inline.monthlyBudgetUsd')}
        </div>
      </div>
      <div className="mt-6 space-y-2 border-t border-border pt-4">
        <FeatureStatusLine featureKey="viewerTranslatedTitles" item={features.viewerTranslatedTitles} />
        <FeatureStatusLine featureKey="viewerCaptionDownload" item={features.viewerCaptionDownload} />
      </div>
      <RelatedSettings settingId="caption-inline" className="mt-5 border-t border-border pt-4" />
    </HelpCard>
  );
}

function UsageSection() {
  const { t, ids, n, view } = useSectionKit();
  const usage = (kind: 'inline' | 'caption' | 'viewer') => view.translations30d.find((r) => r.kind === kind);
  return (
      <HelpCard help="captions.usage" id="caption-usage" className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-usage`}>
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
  );
}

function HistorySection() {
  const { t, ids, view } = useSectionKit();
  return (
      <HelpCard help="captions.history" id="caption-history" className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-history`}>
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
                  <FailedNote failed={a.details?.failed} />
                  {changes?.length ? (
                    <span className="block text-xs">
                      <code dir="ltr">{changes.map((c) => c.path).join(', ')}</code>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </HelpCard>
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
    <HelpCard help="captions.quran" id={settingAnchorId('caption-quran')} className={`${cardClass} ${SETTING_SECTION_CLASS} min-w-0`} aria-labelledby={`${ids}-quran`} data-testid="quran-editions">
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
      <RelatedSettings settingId="caption-quran" className="mb-4 border-t border-border pt-4" />
      {canManage && (
        <div data-setting="quran.add" className="flex flex-wrap items-end gap-3" data-save-bar="">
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
