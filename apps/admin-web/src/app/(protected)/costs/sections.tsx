/**
 * The Costs page's read-only sections (server components): header with the data age and the
 * token notice, budget with forecast and open alerts, breakdown by product and environment with
 * the 30-day trend per env and source, and the top movers. They take translated strings and formats.
 * Spend moved here from Operations (owner, 2026-11-21): the idle cost, the parts and the per-source
 * trend; the drivers and the Cloudflare invoice lines are in details.tsx.
 */
import Link from '@/components/AppLink';
import { TruncatedName } from '@/components/TruncatedName';

import type { Translator } from '@/i18n/translate';
import { linkClass } from '@/components/ui';
import { TrendChart } from './TrendChart';
import type { StackedSeries } from '@/components/charts/StackedBarChart';
import { COST_TREND_KEYS, type CostBudgetPart, type CostEnvKey, type CostMover, type CostResourceKind, type CostsDashboard, type CostTrendKey } from '@/lib/api/costs-types';
import { moversFor, type TrendEnv, type TrendView } from './trendViews';
import { budgetMeter, dailyBudget, idleStatus, type MeterTone, type OpsFormats } from '../operations/model';
import { dataAge, listJoin, parseAlertKey, shareOf, tokenNotice, weekDelta, type Direction } from './model';
import { moneyFormat } from '@al-ummah/shared-types';
import { Sep } from '@/components/Sep';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { CellValue } from '@/components/list/Cell';

export const ENV_KEYS: CostEnvKey[] = ['production', 'stage', 'qa', 'account'];
export const ENV_COLOR: Record<CostEnvKey, string> = {
  production: 'var(--spend-production)',
  stage: 'var(--spend-stage)',
  qa: 'var(--spend-qa)',
  account: 'var(--spend-bunny)',
};
/** The stacked daily chart and the drivers: each env's Cloudflare spend, then the other sources. */
export const TREND_COLOR: Record<CostTrendKey, string> = {
  production: 'var(--spend-production)',
  stage: 'var(--spend-stage)',
  qa: 'var(--spend-qa)',
  bunny: 'var(--spend-bunny)',
  containers: 'var(--spend-containers)',
  ai: 'var(--spend-ai)',
  resend: 'var(--spend-resend)',
  plan: 'var(--spend-plan)',
  fixed: 'var(--spend-fixed)',
};
/**
 * The chart and the groups By type: six of the validated spend colours (chart-palette-contrast.test.ts
 * checks each against the others in every theme), with fixed's for the sources that have no type.
 */
export const KIND_COLOR: Record<CostResourceKind, string> = {
  worker: 'var(--spend-cloudflare)',
  d1: 'var(--spend-containers)',
  r2: 'var(--spend-bunny)',
  queue: 'var(--spend-resend)',
  kv: 'var(--spend-plan)',
  do: 'var(--spend-ai)',
};
export const OTHER_SOURCES_COLOR = 'var(--spend-fixed)';
const PARTS: CostBudgetPart[] = ['cloudflare', 'bunny', 'containers', 'ai', 'resend', 'plan', 'fixed'];
const PART_COLOR: Record<CostBudgetPart, string> = {
  cloudflare: 'var(--spend-cloudflare)',
  bunny: 'var(--spend-bunny)',
  containers: 'var(--spend-containers)',
  ai: 'var(--spend-ai)',
  resend: 'var(--spend-resend)',
  plan: 'var(--spend-plan)',
  fixed: 'var(--spend-fixed)',
};
const TONE_FILL: Record<MeterTone, string> = { ok: 'var(--accent)', warn: 'var(--warning-fg)', danger: 'var(--danger-fg)' };
const TONE_TEXT: Record<MeterTone, string> = { ok: 'text-fg', warn: 'text-warning-fg', danger: 'text-danger-fg' };
/** A cost going up is the bad direction. */
const DIRECTION_TEXT: Record<Direction, string> = { up: 'text-danger-fg', down: 'text-success-fg', flat: 'text-fg-muted' };
const DIRECTION_MARK: Record<Direction, string> = { up: '▲', down: '▼', flat: '–' };

export const sectionTitle = 'text-lg font-semibold text-fg';
export const sectionNote = 'text-sm text-fg-muted';

interface Common {
  t: Translator;
  f: OpsFormats;
}

const envLabel = (t: Translator, env: string) => (ENV_KEYS as string[]).includes(env) ? t(`costs.envs.${env as CostEnvKey}`) : env;

/** An amount on one line: «٢١٤٫٣٧ دولار أمريكي» wrapped between «دولار» and «أمريكي». */
export const keepTogether = (s: string) => s.replace(/ /g, '\u00a0');

/** "+$1.20" / "−$0.80" in the locale's digits. */
export function signedUsd(locale: string): (v: number) => string {
  const nf = moneyFormat(locale, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rtl = locale.startsWith('ar');
  // Sign first in reading order: a true minus, and in Arabic a right-to-left mark before it so the
  // sign sits on the number's right («−٠٫١٠ دولار»), never at the visual end; the amount never wraps
  return (v) => {
    if (Math.round(v * 100) === 0) return keepTogether(nf.format(0));
    const body = keepTogether(nf.format(Math.abs(v)));
    const sign = v > 0 ? '+' : '\u2212';
    return rtl ? `\u200f${sign}${body}` : `${sign}${body}`;
  };
}

function percentList(levels: readonly number[], f: OpsFormats, t: Translator): string {
  return listJoin(levels.map((l) => f.percent(l)), t('common.sep'));
}

export function CostsHeader({ d, t, now }: Common & { d: CostsDashboard | null; now: Date }) {
  const age = d ? dataAge(d.dataAsOf, now) : null;
  // Cloudflare refusing the token makes the data late however recent the last good run was
  const refused = d?.collector.analytics?.state === 'refused';
  const warn = !!age && (age.stale || refused);
  return (
    // An opaque card: its text needs no street plate (globals.css)
    <header className="cost-hero p-5 sm:p-6" data-testid="costs-header" data-solid-surface="">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-3xl">
          <h1 className="text-3xl font-bold text-fg">{t('costs.title')}</h1>
          <p className="mt-1 text-fg-muted">{t('costs.subtitle')}</p>
        </div>
        {age && (
          <Tip as="p" help="costs.data-age" className="cost-pill cost-pill-wrap min-w-0 max-w-full" data-tone={warn ? 'warn' : 'good'} data-testid="costs-data-age" data-stale={warn ? 'true' : 'false'}>
            <span aria-hidden="true" className={`cost-dot ${warn ? 'text-warning-fg' : 'text-success-fg'}`} />
            <span className="min-w-0 break-words tabular-nums">
              {age.never
                ? t('costs.dataNever')
                : fillNodes(t(refused ? 'costs.dataRefused' : age.stale ? 'costs.dataStale' : 'costs.dataAsOf'), { time: <LocalTime value={d!.dataAsOf!} withTime className="whitespace-nowrap" /> })}
            </span>
          </Tip>
        )}
      </div>
      {d && <p className="mt-3 text-xs text-fg-muted">{t('costs.estimated')}</p>}
    </header>
  );
}

/** The no-token banner (prominent) or the release-token note (quiet). */
/** `check`: the "Check again" button (a client component, passed in by the page). */
export function TokenNotice({ d, t, check }: { d: CostsDashboard; t: Translator; check?: React.ReactNode }) {
  const notice = tokenNotice(d.collector, d.connections);
  if (notice === 'release') {
    return (
      <p className="cost-note px-4 py-3 text-sm text-fg" data-testid="costs-token-banner" data-kind="release">
        {t('costs.token.release')}
      </p>
    );
  }
  if (notice === 'refused') return <RefusedNotice d={d} t={t} check={check} />;
  if (notice !== 'missing') return null;
  return (
    <section className="cost-banner p-5" role="status" aria-labelledby="costs-token-title" data-testid="costs-token-banner" data-kind="missing">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="max-w-2xl">
          <h2 id="costs-token-title" className="flex items-center gap-2 text-lg font-semibold text-fg">
            <Tip help="costs.banner-icon" icon className="inline-flex shrink-0">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0 text-warning-fg" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 8a4 4 0 1 1-3.5 6L4 21H3v-3l7-7A4 4 0 0 1 15 8zM16 7h.01" />
              </svg>
            </Tip>
            {t('costs.token.missingTitle')}
          </h2>
          <p className="mt-1 text-sm text-fg">{d.canManage ? t('costs.token.missingManage') : t('costs.token.missingAdmin')}</p>
        </div>
        {d.canManage && (
          <a
            href="/costs/connections#connections"
            className="cost-primary inline-flex min-h-11 items-center rounded px-5 py-2.5 font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2"
            data-testid="costs-token-action"
          >
            {t('costs.token.missingAction')}
          </a>
        )}
      </div>
    </section>
  );
}

/** Warning banner when no monthly budget has been set yet: budget alerts stay quiet until a super admin sets one. */
export function BudgetNotice({ d, t }: { d: CostsDashboard; t: Translator }) {
  if ((d.settings.budgetUsd ?? d.budget.capUsd) !== null) return null;
  return (
    <section className="cost-banner p-5" role="status" aria-labelledby="costs-budget-banner-title" data-testid="costs-budget-banner" data-kind="unset">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="max-w-2xl">
          <h2 id="costs-budget-banner-title" className="flex items-center gap-2 text-lg font-semibold text-fg">
            <Tip help="costs.banner-icon" icon className="inline-flex shrink-0">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0 text-warning-fg" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
              </svg>
            </Tip>
            {t('costs.budget.unsetBannerTitle')}
          </h2>
          <p className="mt-1 text-sm text-fg">{d.canManage ? t('costs.budget.unsetBannerManage') : t('costs.budget.unsetBannerAdmin')}</p>
        </div>
        {d.canManage && (
          <a
            href="/costs/alerts#thresholds"
            className="cost-primary inline-flex min-h-11 items-center rounded px-5 py-2.5 font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2"
            data-testid="costs-budget-action"
          >
            {t('costs.budget.unsetBannerAction')}
          </a>
        )}
      </div>
    </section>
  );
}

function KeyIcon() {
  return (
    <Tip help="costs.banner-icon" icon className="inline-flex shrink-0">
      <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0 text-warning-fg" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M15 8a4 4 0 1 1-3.5 6L4 21H3v-3l7-7A4 4 0 0 1 15 8zM16 7h.01" />
      </svg>
    </Tip>
  );
}

/**
 * Cloudflare refuses the collector's token (no Account Analytics Read): the Cloudflare figures
 * are missing, not zero. Names the permission, where to fix it, and "Check again" for super admins.
 */
function RefusedNotice({ d, t, check }: { d: CostsDashboard; t: Translator; check?: React.ReactNode }) {
  const via = d.collector.analytics?.via === 'test' ? 'test' : 'run';
  const lastGood = d.dataAsOf;
  return (
    <section className="cost-banner p-5" role="alert" aria-labelledby="costs-token-title" data-testid="costs-token-banner" data-kind="refused" data-via={via}>
      <h2 id="costs-token-title" className="flex items-start gap-2 text-lg font-semibold text-fg">
        <KeyIcon />
        <span>{t('costs.token.refusedTitle')}</span>
      </h2>
      <p className="mt-1 max-w-3xl text-sm text-fg" data-testid="costs-token-permission">
        {fillNodes(t(d.collector.tokenSource === 'admin' ? 'costs.token.refusedAdminToken' : 'costs.token.refusedSharedToken'), {
          permission: (
            <span dir="ltr" className="whitespace-nowrap font-semibold">
              {t('costs.token.permission')}
            </span>
          ),
        })}
      </p>
      <p className="mt-1 max-w-3xl text-sm text-fg">{lastGood ? fillNodes(t('costs.token.refusedSince'), { time: <LocalTime value={lastGood} withTime className="whitespace-nowrap" /> }) : t('costs.token.refusedNever')}</p>
      <div className="mt-3 flex flex-wrap items-start gap-3">
        {d.canManage ? (
          <>
            {check}
            <a href="/costs/connections#connections" className={`${linkClass} inline-flex min-h-11 items-center`} data-testid="costs-token-action">
              {t('costs.token.refusedAction')}
            </a>
          </>
        ) : (
          <p className="text-sm text-fg-muted">{t('costs.token.refusedAdmin')}</p>
        )}
      </div>
    </section>
  );
}

export function CollectorFailures({ d, t }: Common & { d: CostsDashboard }) {
  if (!d.collector.lastJobFailures.length) return null;
  return (
    <div className="cost-note px-4 py-3 text-sm" data-testid="costs-collector-failures">
      <ul className="space-y-1 text-fg">
        {d.collector.lastJobFailures.map((j) => (
          <li key={`${j.job}-${j.at}`}>
            {fillNodes(t('costs.failures', { job: j.job }), { time: <LocalTime value={j.at} withTime /> })}
          </li>
        ))}
      </ul>
      <Link href="/errors" className={`${linkClass} mt-1 inline-block`}>{t('costs.failuresLink')}</Link>
    </div>
  );
}

function Stat({ help, label, value, sub, tone = 'ok', testId }: { help: HelpId; label: string; value: string; sub?: React.ReactNode; tone?: MeterTone; testId: string }) {
  return (
    <HelpCard as="div" dl help={help} className="cost-tile p-4">
      <dt className="text-sm text-fg-muted">{label}</dt>
      <dd className={`mt-1 text-2xl font-semibold tabular-nums ${TONE_TEXT[tone]}`} data-testid={testId}>{value}</dd>
      {sub ? <dd className="mt-1 text-xs text-fg-muted tabular-nums">{sub}</dd> : null}
    </HelpCard>
  );
}

/** An alert line for the page: a resource name is an LTR isolate that never breaks at its hyphens. */
export function AlertLine({ d, alertKey, t, f }: Common & { d: CostsDashboard; alertKey: string }) {
  const a = parseAlertKey(alertKey);
  if (a.type !== 'spike' || a.total) return <bdi>{alertText(d, alertKey, t, f)}</bdi>;
  const name = d.spikes.find((s) => s.key === alertKey)?.name ?? a.resource;
  return (
    <span>
      {fillNodes(t('costs.budget.alert.spikeResource'), {
        name: <span dir="ltr" className="whitespace-nowrap" data-testid="costs-alert-name">{name}</span>,
        env: envLabel(t, a.env),
      })}
    </span>
  );
}

export function alertText(d: CostsDashboard, key: string, t: Translator, f: OpsFormats): string {
  const a = parseAlertKey(key);
  if (a.type === 'budget') return a.percent === 100 ? t('costs.budget.alert.budgetFull', { month: f.month(a.month) }) : t('costs.budget.alert.budget', { percent: f.percent(a.percent / 100), month: f.month(a.month) });
  if (a.type === 'allowance' || a.type === 'allowanceProjected') {
    const period = a.period.length === 7 ? f.month(a.period) : t('costs.budget.alert.periodFrom', { day: f.day(a.period) });
    return t(`costs.budget.alert.${a.type}`, { meter: t(`costs.cloudflare.meters.${a.meter}`), period });
  }
  if (a.type === 'projected') return t('costs.budget.alert.projected', { month: f.month(a.month) });
  if (a.type === 'spike') {
    if (a.total) return t('costs.budget.alert.spikeTotal', { env: envLabel(t, a.env) });
    const name = d.spikes.find((s) => s.key === key)?.name ?? a.resource;
    return t('costs.budget.alert.spikeResource', { name, env: envLabel(t, a.env) });
  }
  return t('costs.budget.alert.other', { key: a.key });
}

export function BudgetSection({ d, t, f }: Common & { d: CostsDashboard }) {
  const b = d.budget;
  const cap = d.settings.budgetUsd ?? b.capUsd;
  const m = budgetMeter({ ...b, levels: d.settings.budgetLevels });
  const left = cap !== null ? Math.max(0, cap - b.mtd) : null;
  const idle = idleStatus(d.idle);
  const idleByEnv = (['production', 'stage', 'qa'] as const)
    .filter((e) => (d.idle.byEnv[e] ?? 0) > 0)
    // Each name stays on the line of its amount
    .map((e) => `${t(`costs.envs.${e}`)} ${f.usd(d.idle.byEnv[e] ?? 0)}`.replace(/ /g, '\u00a0'));
  return (
    <HelpCard help="costs.budget" className="cost-panel p-5 sm:p-6" aria-labelledby="costs-budget-title" data-testid="costs-budget">
      <h2 id="costs-budget-title" className={sectionTitle}>{t('costs.budget.title')}</h2>
      <p className={sectionNote}>{t('costs.budget.note')}</p>

      <div className="mt-5">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm text-fg-muted">
            {/* The month's spend in large type. f.usd keeps an amount on one line (no-break spaces), but «٠٫٠٤ دولار أمريكي»
                at 36px is wider than a 360px phone's panel in some fonts (TABS-VP, WebKit on Linux): smaller type on a phone,
                and here it may wrap between the words rather than push the page sideways. */}
            <span className={`text-3xl font-bold tabular-nums sm:text-4xl ${TONE_TEXT[m.tone]}`} data-testid="costs-budget-spent">{f.usd(b.mtd).replace(/\u00a0/g, ' ')}</span>{' '}
            <span data-testid="costs-budget-cap">
              {cap !== null ? t('costs.budget.ofBudget', { cap: f.usd(cap), month: f.month(b.month) }) : t('costs.budget.unsetInMonth', { month: f.month(b.month) })}
            </span>
          </p>
          <p className={`text-sm tabular-nums ${TONE_TEXT[m.projectedTone]}`}>
            {cap !== null && b.projectedShare !== null
              ? t('costs.budget.forecastShort', { value: f.usd(d.forecast.trailing), percent: f.rate(b.projectedShare) })
              : t('costs.budget.forecastShortUnset', { value: f.usd(d.forecast.trailing) })}
          </p>
        </div>
        {cap !== null ? (
          <>
            <Tip
              as="div"
              help="costs.budget-meter"
              detail={t('costs.budget.meterText', { spent: f.usd(b.mtd), cap: f.usd(cap), projected: f.usd(d.forecast.trailing) })}
              role="meter"
              aria-label={t('costs.budget.meter')}
              aria-valuemin={0}
              aria-valuemax={cap}
              aria-valuenow={Math.min(b.mtd, cap)}
              aria-valuetext={t('costs.budget.meterText', { spent: f.usd(b.mtd), cap: f.usd(cap), projected: f.usd(d.forecast.trailing) })}
              className="cost-bar-track relative h-5 w-full overflow-hidden border border-border"
              data-testid="costs-budget-meter"
              data-level={b.level}
            >
              <div
                className="absolute inset-y-0 start-0"
                style={{ width: `${m.projectedPct}%`, background: `repeating-linear-gradient(135deg, color-mix(in srgb, ${TONE_FILL[m.projectedTone]} 40%, transparent) 0 6px, transparent 6px 11px)` }}
              />
              <div
                className="absolute inset-y-0 start-0 rounded-full"
                style={{ width: `${m.spentPct}%`, background: `linear-gradient(90deg, color-mix(in srgb, ${TONE_FILL[m.tone]} 65%, var(--surface)), ${TONE_FILL[m.tone]})`, boxShadow: '0 0 12px -2px var(--m-glow, transparent)' }}
              />
              {m.ticks.map((tick) => (
                <span key={tick} aria-hidden="true" className="absolute inset-y-0 w-0.5 bg-fg-muted" style={{ insetInlineStart: `${tick}%` }} />
              ))}
            </Tip>
            <div className="relative mt-1 h-4 text-xs text-fg-muted tabular-nums" aria-hidden="true">
              {m.ticks.map((tick) => (
                <span key={tick} className="absolute -translate-x-1/2 rtl:translate-x-1/2" style={{ insetInlineStart: `${tick}%` }}>{f.percent(tick / 100)}</span>
              ))}
              {/* The budget is in the line above the bar; on a phone this label ran into the 80% tick */}
              <span className="absolute end-0 hidden sm:inline">{f.usd(cap)}</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-muted">
              <Tip help="costs.budget-meter" detail={`${t('costs.budget.legendSpent')}: ${f.usd(b.mtd)}`} className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-2.5 w-4 rounded-full" style={{ background: TONE_FILL[m.tone] }} />{t('costs.budget.legendSpent')}</Tip>
              <Tip help="costs.budget-meter" detail={`${t('costs.budget.legendForecast')}: ${f.usd(d.forecast.trailing)}`} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="inline-block h-2.5 w-4 rounded-full border border-border" style={{ background: `repeating-linear-gradient(135deg, color-mix(in srgb, ${TONE_FILL[m.projectedTone]} 55%, transparent) 0 3px, transparent 3px 6px)` }} />
                {t('costs.budget.legendForecast')}
              </Tip>
              <span data-testid="costs-budget-levels">{t('costs.budget.levels', { levels: percentList(d.settings.budgetLevels, f, t) })}</span>
            </div>
          </>
        ) : (
          <p className="cost-note px-4 py-3 text-sm text-fg" data-testid="costs-budget-unset">
            {d.canManage ? t('costs.budget.unsetNoteManage') : t('costs.budget.unsetNoteAdmin')}{' '}
            {d.canManage && <a href="/costs/alerts#thresholds" className={`${linkClass} underline`}>{t('costs.budget.setPrompt')}</a>}
          </p>
        )}
      </div>

      <dl className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat help="costs.spent" label={t('costs.budget.spent')} value={f.usd(b.mtd)} sub={cap !== null && b.share !== null ? t('costs.budget.share', { percent: f.rate(b.share) }) : t('costs.budget.spentSub')} tone={m.tone} testId="costs-spent" />
        <Stat
          help="costs.forecast"
          label={t('costs.budget.forecast')}
          value={f.usd(d.forecast.trailing)}
          sub={
            <>
              <span className="block">{t('costs.budget.forecastSub')}</span>
              <span className="block" data-testid="costs-forecast-linear">{d.forecast.linear === null ? t('costs.budget.linearEarly') : t('costs.budget.linear', { value: f.usd(d.forecast.linear) })}</span>
            </>
          }
          tone={m.projectedTone}
          testId="costs-forecast"
        />
        <Stat
          help="costs.idle"
          label={t('costs.budget.idleTitle')}
          value={f.usd(d.idle.monthlyUsd)}
          sub={
            <>
              <span className={`block text-balance ${idle.under ? 'text-success-fg' : 'text-danger-fg'}`} data-testid="costs-idle-status">
                {idle.under ? t('costs.budget.idleUnder', { target: f.usd(d.idle.targetUsd) }) : t('costs.budget.idleOver', { target: f.usd(d.idle.targetUsd), over: f.usd(idle.overBy) })}
              </span>
              <span className="block text-balance" data-testid="costs-idle-parts">
                {t('costs.budget.idleCloudflare', { value: f.usd(d.idle.parts.cloudflare ?? 0), envs: listJoin(idleByEnv, t('common.sep')) || '—' })}
              </span>
            </>
          }
          tone={idle.under ? 'ok' : 'danger'}
          testId="costs-idle"
        />
        {left !== null ? (
          <Stat help="costs.left" label={t('costs.budget.left')} value={f.usd(left)} sub={t('costs.budget.leftSub', { month: f.month(b.month) })} testId="costs-left" />
        ) : (
          <Stat
            help="costs.left"
            label={t('costs.budget.monthlyBudget')}
            value={t('costs.budget.notSet')}
            sub={d.canManage ? <a href="/costs/alerts#thresholds" className={linkClass}>{t('costs.budget.setPrompt')}</a> : t('costs.budget.superAdminPrompt')}
            tone="warn"
            testId="costs-left"
          />
        )}
      </dl>

      <PartsBar d={d} t={t} f={f} />

      <div className="mt-6" data-testid="costs-alerts-open">
        <h3 className="mb-2 text-sm font-semibold text-fg">{t('costs.budget.alertsTitle')}</h3>
        {d.alerts.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="costs-alerts-empty">{t('costs.budget.alertsEmpty')}</p>
        ) : (
          <>
            <ul className="space-y-2">
              {d.alerts.map((a) => {
                const kind = parseAlertKey(a.key).type;
                return (
                  <li key={a.key} className="cost-tile flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm" data-testid="costs-alert" data-kind={kind}>
                    <span className="inline-flex items-center gap-2 text-fg">
                      <Tip help="costs.alert-colour" icon className={`cost-dot cost-dot-first-line ${kind === 'spike' ? 'text-warning-fg' : 'text-danger-fg'}`} />
                      <AlertLine d={d} alertKey={a.key} t={t} f={f} />
                    </span>
                    <span className="text-xs text-fg-muted tabular-nums">{fillNodes(t('costs.budget.opened'), { time: <LocalTime value={a.opened_at} withTime className="whitespace-nowrap" /> })}</span>
                  </li>
                );
              })}
            </ul>
            <Link href="/errors" className={`${linkClass} mt-2 inline-block text-sm`} data-testid="costs-alerts-link">{t('costs.budget.alertsLink')}</Link>
          </>
        )}
      </div>
    </HelpCard>
  );
}

/** Where the month's spend goes: Cloudflare at billed rates, the other sources, the plan and the fixed costs. */
function PartsBar({ d, t, f }: Common & { d: CostsDashboard }) {
  const parts = d.budget.parts;
  const total = PARTS.reduce((s, p) => s + (parts[p]?.mtd ?? 0), 0);
  const active = PARTS.filter((p) => (parts[p]?.mtd ?? 0) > 0);
  return (
    <div className="mt-6" data-testid="costs-parts">
      <h3 className="mb-2 text-sm font-semibold text-fg">{t('costs.budget.partsTitle')}</h3>
      {total > 0 && (
        <Tip
          as="div"
          help="costs.parts"
          icon
          detail={active.map((p) => `${t(`costs.budget.parts.${p}`)}: ${f.usd(parts[p]?.mtd ?? 0)} (${f.rate(shareOf(parts[p]?.mtd ?? 0, total))})`)}
          className="cost-bar-track cost-bar-segmented mb-3 flex h-2.5 w-full overflow-hidden"
          data-testid="costs-parts-bar"
        >
          {active.map((p) => (
            <span key={p} aria-hidden="true" className="min-w-[3px]" style={{ width: `${shareOf(parts[p]?.mtd ?? 0, total) * 100}%`, background: PART_COLOR[p] }} />
          ))}
        </Tip>
      )}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4 xl:grid-cols-7">
        {PARTS.map((p) => (
          <div key={p} data-testid={`costs-part-${p}`}>
            <Tip as="dt" help="costs.parts" detail={`${t(`costs.budget.parts.${p}`)}: ${f.usd(parts[p]?.mtd ?? 0)}`} className="flex items-center gap-1.5 text-xs text-fg-muted">
              <span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 rounded-sm" style={{ background: PART_COLOR[p] }} />
              {t(`costs.budget.parts.${p}`)}
            </Tip>
            <dd className="text-sm font-medium text-fg tabular-nums">{f.usd(parts[p]?.mtd ?? 0)}</dd>
            <dd className="text-xs text-fg-muted tabular-nums">{t('costs.budget.partProjected', { value: f.usd(parts[p]?.projected ?? 0) })}</dd>
            {/* The idle month by source: these add up to the idle tile */}
            <dd className="text-xs text-fg-muted tabular-nums" data-testid={`costs-part-${p}-idle`}>{t('costs.budget.partIdle', { value: f.usd(p === 'resend' ? 0 : (d.idle.parts[p] ?? 0)) })}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-fg-muted">{t('costs.budget.partsNote')}</p>
    </div>
  );
}

function DeltaText({ last7, prev7, t, f, signed }: Common & { last7: number; prev7: number; signed: (v: number) => string }) {
  const delta = weekDelta(last7, prev7);
  const label = delta.direction === 'flat' ? t('costs.breakdown.flat') : t(delta.direction === 'up' ? 'costs.breakdown.up' : 'costs.breakdown.down', { value: f.usd(Math.abs(delta.change)) });
  return (
    <Tip help="costs.change" className={`inline-flex items-center gap-1 whitespace-nowrap tabular-nums ${DIRECTION_TEXT[delta.direction]}`} data-direction={delta.direction}>
      <span aria-hidden="true">{DIRECTION_MARK[delta.direction]}</span>
      <span className="sr-only">{label}</span>
      <span aria-hidden="true">{delta.direction === 'flat' ? label : signed(delta.change)}</span>
      {delta.share !== null && delta.direction !== 'flat' && <span className="text-xs text-fg-muted" aria-hidden="true">({f.rate(Math.abs(delta.share))})</span>}
    </Tip>
  );
}

const th = 'px-3 py-2 font-medium whitespace-nowrap';

export function ProductsPanel({ d, t, f, locale }: Common & { d: CostsDashboard; locale: string }) {
  const total = d.products.reduce((s, p) => s + p.mtd, 0);
  const signed = signedUsd(locale);
  const notes = [
    d.sources.bunny === 'estimate' ? t('costs.sources.bunnyEstimate') : null,
    d.sources.containers === 'estimate' ? t('costs.sources.containersEstimate') : null,
    d.sources.resend === 'none' ? t('costs.sources.resendNone') : null,
  ].filter((n): n is string => !!n);
  return (
    <HelpCard help="costs.products" className="cost-panel min-w-0 p-5 sm:p-6" aria-labelledby="costs-products-title" data-testid="costs-products">
      <h2 id="costs-products-title" className={sectionTitle}>{t('costs.breakdown.productsTitle')}</h2>
      <p className={`${sectionNote} mb-3`}>{t('costs.breakdown.productsNote')}</p>
      {d.products.length === 0 ? (
        <p className="text-fg-muted" data-testid="costs-products-empty">{t('costs.breakdown.empty')}</p>
      ) : (
        <>
        <ul className="space-y-2 sm:hidden" data-testid="costs-products-list">
          {d.products.map((p) => {
            const share = shareOf(p.mtd, total);
            return (
              <li key={p.product} className="cost-tile p-3" data-product={p.product}>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="font-medium text-fg"><bdi>{t(`costs.products.${p.product}`)}</bdi></span>
                  <span className="font-semibold text-fg tabular-nums">{f.usd(p.mtd)}</span>
                </div>
                <Tip help="costs.share-bar" icon detail={t('costs.breakdown.share', { percent: f.rate(share) })} className="cost-bar-track mt-2 block h-1.5 w-full overflow-hidden">
                  <span aria-hidden="true" className="cost-bar-fill block h-full" style={{ width: `${Math.max(share > 0 ? 2 : 0, share * 100)}%` }} />
                </Tip>
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <div><dt className="text-fg-muted">{t('costs.breakdown.projected')}</dt><dd className="text-fg tabular-nums">{f.usd(p.projected)}</dd></div>
                  <div><dt className="text-fg-muted">{t('costs.breakdown.last7')}</dt><dd className="text-fg tabular-nums">{f.usd(p.last7)}</dd></div>
                  <div className="col-span-2 flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-fg-muted">{t('costs.breakdown.share', { percent: f.rate(share) })}</dt>
                    <dd><DeltaText last7={p.last7} prev7={p.prev7} t={t} f={f} signed={signed} /></dd>
                  </div>
                </dl>
              </li>
            );
          })}
        </ul>
        <div className="relative -mx-3 hidden overflow-x-auto sm:block focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" tabIndex={0} role="region" aria-label={t('costs.breakdown.productsTitle')}>
          <table className="w-full min-w-[34rem] text-sm">
            <caption className="sr-only">{t('costs.breakdown.productsTitle')}</caption>
            <thead>
              <tr className="text-fg-muted">
                <th scope="col" className={`${th} text-start`}>{t('costs.breakdown.product')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.breakdown.mtd')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.breakdown.projected')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.breakdown.last7')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.breakdown.change')}</th>
              </tr>
            </thead>
            <tbody>
              {d.products.map((p) => {
                const share = shareOf(p.mtd, total);
                return (
                  <tr key={p.product} className="border-t border-border" data-testid="costs-product-row" data-product={p.product}>
                    <th scope="row" className="px-3 py-2.5 text-start font-normal">
                      <span className="font-medium text-fg"><bdi>{t(`costs.products.${p.product}`)}</bdi></span>
                      <span className="mt-1.5 flex items-center gap-2">
                        <Tip help="costs.share-bar" icon detail={t('costs.breakdown.share', { percent: f.rate(share) })} className="cost-bar-track block h-1.5 w-20 shrink-0 overflow-hidden">
                          <span aria-hidden="true" className="cost-bar-fill block h-full" style={{ width: `${Math.max(share > 0 ? 3 : 0, share * 100)}%` }} />
                        </Tip>
                        <span className="whitespace-nowrap text-xs text-fg-muted tabular-nums">{t('costs.breakdown.share', { percent: f.rate(share) })}</span>
                      </span>
                    </th>
                    <td className="px-3 py-2.5 text-end font-medium text-fg tabular-nums"><CellValue value={f.usd(p.mtd)} /></td>
                    <td className="px-3 py-2.5 text-end text-fg-muted tabular-nums"><CellValue value={f.usd(p.projected)} /></td>
                    <td className="px-3 py-2.5 text-end text-fg-muted tabular-nums"><CellValue value={f.usd(p.last7)} /></td>
                    <td className="px-3 py-2.5 text-end"><DeltaText last7={p.last7} prev7={p.prev7} t={t} f={f} signed={signed} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      )}
      {d.products.length > 0 && (
        // List price to the budget's billed figure, so the two totals on the page visibly agree
        <p className="cost-tile mt-3 px-3 py-2 text-sm text-fg tabular-nums" data-testid="costs-products-reconcile" data-help-exempt="a note line of the By product card">
          {t('costs.breakdown.reconcile', { list: f.usd(total), included: f.usd(Math.max(0, total - d.budget.mtd)), billed: f.usd(d.budget.mtd) })}
        </p>
      )}
      {notes.length > 0 && (
        <ul className="mt-3 space-y-0.5 text-xs text-fg-muted" data-testid="costs-source-notes">
          {notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}
    </HelpCard>
  );
}

export function EnvsPanel({ d, t, f }: Common & { d: CostsDashboard }) {
  const values = ENV_KEYS.map((e) => ({ env: e, value: d.envs[e] ?? 0 }));
  const total = values.reduce((s, v) => s + v.value, 0);
  const active = values.filter((v) => v.value > 0);
  return (
    <HelpCard help="costs.envs" className="cost-panel min-w-0 p-5 sm:p-6" aria-labelledby="costs-envs-title" data-testid="costs-envs">
      <h2 id="costs-envs-title" className={sectionTitle}>{t('costs.breakdown.envsTitle')}</h2>
      <p className={`${sectionNote} mb-4`}>{t('costs.breakdown.envsNote')}</p>
      <Tip
        as="div"
        help="costs.env-colours"
        icon
        detail={values.map((v) => `${t(`costs.envs.${v.env}`)}: ${f.usd(v.value)} (${f.rate(shareOf(v.value, total))})`)}
        className={`cost-bar-track mb-4 flex h-3 w-full overflow-hidden ${total > 0 ? 'cost-bar-segmented' : ''}`}
        data-testid="costs-envs-bar"
      >
        {total > 0 && active.map((v) => <span key={v.env} aria-hidden="true" className="min-w-[3px]" style={{ width: `${shareOf(v.value, total) * 100}%`, background: ENV_COLOR[v.env] }} />)}
      </Tip>
      {/* Four across while the panel is full width; two once it sits beside By product (1800 px, page.tsx).
          A range, because Tailwind emits min-[1800px] before lg, so lg:grid-cols-4 would win over it. */}
      <dl className="grid grid-cols-1 gap-3 min-[440px]:grid-cols-2 lg:max-[1799px]:grid-cols-4">
        {values.map((v) => (
          <HelpCard as="div" dl help="costs.env-total" key={v.env} className="cost-tile p-3" data-testid={`costs-env-${v.env}`}>
            <Tip as="dt" help="costs.env-colours" className="flex items-center gap-1.5 text-xs text-fg-muted">
              <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: ENV_COLOR[v.env] }} />
              {t(`costs.envs.${v.env}`)}
            </Tip>
            <dd className="mt-1 text-xl font-semibold text-fg tabular-nums">{f.usd(v.value)}</dd>
            <dd className="text-xs text-fg-muted tabular-nums">{f.rate(shareOf(v.value, total))}</dd>
          </HelpCard>
        ))}
      </dl>
    </HelpCard>
  );
}

/** The chart's series for the tab's environment and view, its title, and whether it draws the daily budget. */
export function trendSeries(d: CostsDashboard, t: Translator, env: TrendEnv = 'all', view: TrendView = 'resource') {
  const zero = () => d.trend.days.map(() => 0);
  const envName = env === 'all' ? '' : t(`costs.envs.${env}`);
  const kinds = view === 'type' ? d.trendByKind?.[env] : undefined;
  if (kinds) {
    const series: StackedSeries[] = kinds.map((k) => ({ key: k.key, label: t(`costs.trendViews.kinds.${k.key}`), color: KIND_COLOR[k.key], values: k.values }));
    if (env === 'all') {
      // Azure's "grouped by service": the sources with no resource type in one series, so the bars keep their total
      const others = d.trend.series.filter((x) => !['production', 'stage', 'qa'].includes(x.key));
      series.push({ key: 'other', label: t('costs.trendViews.other'), color: OTHER_SOURCES_COLOR, values: d.trend.days.map((_, i) => Math.round(others.reduce((sum, x) => sum + (x.values[i] ?? 0) * 100, 0)) / 100) });
    }
    const shown = series.filter((x) => x.values.some((v) => v > 0));
    return {
      series: shown.length ? shown : [{ key: 'total', label: t('costs.breakdown.total'), color: 'var(--chart-1)', values: zero() }],
      title: env === 'all' ? t('costs.trendViews.trendTitleType') : t('costs.trendViews.trendTitleTypeEnv', { env: envName }),
      budget: env === 'all',
      note: env === 'all' ? t('costs.trendViews.typeNote') : `${t('costs.trendViews.typeNote')} ${t('costs.trendViews.envNote', { env: envName })}`,
      byType: true,
    };
  }
  // Without admin-api's trendByKind (an older deploy), By type keeps the usual series and says why
  const missing = view === 'type' ? t('costs.trendViews.typeMissing') : '';
  if (env !== 'all') {
    const values = d.trend.series?.find((x) => x.key === env)?.values ?? zero();
    return {
      series: [{ key: env, label: t(`costs.breakdown.trendKeys.${env}`), color: TREND_COLOR[env], values }],
      title: t('costs.trendViews.trendTitleEnv', { env: envName }),
      budget: false,
      note: [missing, t('costs.trendViews.envNote', { env: envName })].filter(Boolean).join(' '),
      byType: false,
    };
  }
  const series = COST_TREND_KEYS.map((key) => ({
    key,
    label: t(`costs.breakdown.trendKeys.${key}`),
    color: TREND_COLOR[key],
    values: d.trend.series?.find((x) => x.key === key)?.values ?? zero(),
  })).filter((x) => x.values.some((v) => v > 0));
  return {
    series: series.length ? series : [{ key: 'total', label: t('costs.breakdown.total'), color: 'var(--chart-1)', values: d.trend.values }],
    title: t('costs.breakdown.trendTitle'),
    budget: true,
    note: missing,
    byType: false,
  };
}

export function TrendPanel({ d, t, f, locale, now = Date.now(), env = 'all', view = 'resource' }: Common & { d: CostsDashboard; locale: string; now?: number; env?: TrendEnv; view?: TrendView }) {
  const cap = d.settings.budgetUsd ?? d.budget.capUsd;
  // The daily budget is the whole account's: drawn on All only, not over one environment's slice
  const view0 = trendSeries(d, t, env, view);
  const daily = cap !== null && view0.budget ? dailyBudget(cap, d.budget.month) : null;
  return (
    <HelpCard help="costs.trend" className="cost-panel p-5 sm:p-6" aria-label={view0.title} data-testid="costs-trend-panel" data-env={env} data-view={view} data-by-type={view0.byType ? 'true' : 'false'}>
      {/* Days on the viewer's calendar: drawn in UTC on the server, local straight after hydration */}
      <TrendChart
        help="costs.trend"
        title={view0.title}
        days={d.trend.days}
        series={view0.series}
        now={now}
        locale={locale}
        axisUnit={t('costs.breakdown.axisUnit')}
        reference={daily !== null ? { value: daily, label: t('costs.breakdown.dailyBudget', { value: f.usd(daily) }) } : undefined}
        labels={{ chart: view0.title, table: t('costs.breakdown.table'), day: t('costs.breakdown.day'), total: t('costs.breakdown.total'), empty: t('costs.breakdown.empty30'), tableUnit: t('costs.breakdown.tableUnit') }}
        text={{
          note: t('costs.breakdown.trendNote'),
          noteToday: t('costs.breakdown.trendNoteToday'),
          utcLabel: t('costs.breakdown.utcDays'),
          utcOne: t('costs.breakdown.utcDayOne', { days: '{days}' }),
          utcTwo: t('costs.breakdown.utcDayTwo', { days: '{days}' }),
          utcMany: t('costs.breakdown.utcDayMany', { days: '{days}' }),
          utcSep: t('costs.breakdown.utcDaySep'),
          // Filled in the browser with the bar chosen there
          detail: t('costs.breakdown.trendDetail', { day: '{day}', total: '{total}', utc: '{utc}' }),
        }}
        testId="costs-trend"
      />
      {view0.note && <p className="mt-2 text-xs text-fg-muted" data-testid="costs-trend-scope-note">{view0.note}</p>}
    </HelpCard>
  );
}

function MoversTable({ title, rows, empty, testId, t, locale }: { t: Translator; title: string; rows: CostMover[]; empty: string; testId: string; locale: string }) {
  const signed = signedUsd(locale);
  return (
    <div className="min-w-0" data-testid={testId}>
      <h3 className="mb-2 text-sm font-semibold text-fg">{title}</h3>
      {rows.length === 0 ? (
        <p className="cost-tile px-3 py-4 text-sm text-fg-muted" data-testid={`${testId}-empty`} data-help-exempt="the empty state of a list in the Top movers card">{empty}</p>
      ) : (
        <div className="cost-tile relative overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" tabIndex={0} role="region" aria-label={title} data-help-exempt="the scroller of a table in the Top movers card">
          <table className="w-full text-sm">
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr className="text-fg-muted">
                <th scope="col" className={`${th} text-start`}>{t('costs.movers.name')}</th>
                <th scope="col" className={`${th} hidden text-end sm:table-cell`}>{t('costs.movers.change')}</th>
                <th scope="col" className={`${th} hidden text-end sm:table-cell`}>{t('costs.movers.impact')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => {
                const dir = m.change > 0 ? 'up' : m.change < 0 ? 'down' : 'flat';
                const label = (['containers', 'workers_ai', 'bunny', 'resend'] as string[]).includes(m.label) ? t(`costs.products.${m.product}`) : m.label;
                return (
                  <tr key={m.id} className="border-t border-border" data-testid="costs-mover-row" data-direction={dir}>
                    <th scope="row" className="w-full max-w-0 px-3 py-2 text-start font-normal">
                      {/* A resource name is one token: it never breaks at its hyphens, and one longer than the
                          tile ends in an ellipsis, full on hover or tap (a 390px phone cut the table off).
                          On a phone the change goes under it, so the Arabic amounts («دولار أمريكي») don't squeeze it */}
                      <span className="block min-w-0 text-start font-medium text-fg"><TruncatedName name={label} /></span>
                      <span className="block text-xs text-fg-muted"><bdi>{t(`costs.products.${m.product}`)}</bdi><Sep locale={locale} />{envLabel(t, m.env)}</span>
                      <span className={`mt-1 flex flex-wrap items-baseline gap-x-3 tabular-nums sm:hidden ${DIRECTION_TEXT[dir]}`} data-testid="costs-mover-change-phone">
                        <Tip help="costs.change" className="whitespace-nowrap"><span aria-hidden="true">{DIRECTION_MARK[dir]} </span>{signed(m.change)}</Tip>
                        <span className="whitespace-nowrap text-xs text-fg-muted">{t('costs.movers.perMonth', { value: signed(m.monthlyImpact) })}</span>
                      </span>
                    </th>
                    <td className={`hidden px-3 py-2 text-end tabular-nums whitespace-nowrap sm:table-cell ${DIRECTION_TEXT[dir]}`}>
                      <Tip help="costs.change"><span aria-hidden="true">{DIRECTION_MARK[dir]} </span>{signed(m.change)}</Tip>
                    </td>
                    <td className="hidden px-3 py-2 text-end text-fg-muted tabular-nums whitespace-nowrap sm:table-cell"><CellValue value={signed(m.monthlyImpact)} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function MoversSection({ d, t, locale, env = 'all' }: { t: Translator; d: CostsDashboard; locale: string; env?: TrendEnv }) {
  const movers = moversFor(d, env);
  return (
    <HelpCard help="costs.movers" className="cost-panel p-5 sm:p-6" aria-labelledby="costs-movers-title" data-testid="costs-movers">
      <h2 id="costs-movers-title" className={sectionTitle}>{t('costs.movers.title')}</h2>
      <p className={`${sectionNote} mb-4`} data-env={env}>{env === 'all' ? t('costs.movers.note') : t('costs.trendViews.moversNoteEnv', { env: t(`costs.envs.${env}`) })}</p>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <MoversTable title={t('costs.movers.up')} rows={movers.up} empty={t('costs.movers.emptyUp')} testId="costs-movers-up" t={t} locale={locale} />
        <MoversTable title={t('costs.movers.down')} rows={movers.down} empty={t('costs.movers.emptyDown')} testId="costs-movers-down" t={t} locale={locale} />
      </div>
    </HelpCard>
  );
}
