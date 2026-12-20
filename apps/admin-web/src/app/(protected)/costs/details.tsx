/**
 * Costs page details (server components):
 *
 * - Cloudflare, list price against billed (COST-GAPS, owner 2026-11-21): this month's usage per
 *   invoice line, every line of the bill (containers and Workers AI included, the $0.00 ones too),
 *   grouped by product: ours, the whole account's (Billing Read) and the gap between them, how far
 *   through the account-wide allowance the month is, and what Cloudflare bills past it.
 * - Containers: the media transcoder per environment and application (CPU, memory, disk, egress).
 * - The biggest drivers (moved from Operations): each Cloudflare resource's month so far at list
 *   price, its idle floor, an open jump and its last 14 days.
 */
import Link from '@/components/AppLink';
import { TruncatedName } from '@/components/TruncatedName';
import type { Translator } from '@/i18n/translate';
import { linkClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { ChartTips, Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { billLine, toMeterUnit, CF_METERS, CF_PRODUCT_METERS, type CfMeterKey } from '@al-ummah/shared-types';
import type { CostCloudflareLine, CostContainerApp, CostDriver, CostsDashboard } from '@/lib/api/costs-types';
import type { OpsFormats } from '../operations/model';
import { KIND_COLOR, sectionNote, sectionTitle, TREND_COLOR } from './sections';
import { driversFor, groupByEnv, groupByKind, spikesFor, type DriverGroup, type TrendEnv, type TrendView } from './trendViews';
import { CellValue } from '@/components/list/Cell';

interface Common {
  t: Translator;
  f: OpsFormats;
}

const th = 'px-3 py-2 font-medium whitespace-nowrap';

/** A meter's usage in its own unit: GB-months for storage, seconds for containers, hours for Browser Run, else a count. */
export function usage(line: Pick<CostCloudflareLine, 'key'>, value: number, t: Translator, f: OpsFormats): string {
  const k = line.key;
  if (k.endsWith('_storage_gb')) return t('costs.cloudflare.gbMonths', { value: Math.abs(value) >= 1000 ? f.countNoun(value) : f.gb(value) });
  // Egress in GB, a terabyte from 1,000 GB (the allowance reads "1 TB", as Cloudflare prices it)
  if (k.startsWith('containers_egress_')) return Math.abs(value) >= 1000 ? t('costs.cloudflare.tb', { value: f.gb(value / 1000) }) : t('costs.cloudflare.gbAmount', { value: f.gb(value) });
  if (k === 'containers_vcpu_s') return t('costs.cloudflare.vcpuSeconds', { value: f.countNoun(value) });
  if (k === 'containers_memory_gib_s') return t('costs.cloudflare.gibSeconds', { value: f.countNoun(value) });
  if (k === 'containers_disk_gb_s' || k === 'do_gb_seconds') return t('costs.cloudflare.gbSeconds', { value: f.countNoun(value) });
  if (k === 'workers_ai_neurons') return t('costs.cloudflare.neurons', { value: f.countNoun(value) });
  // Hours agree with their number in Arabic («١٠ ساعات»)
  if (k === 'browser_hours') return t('costs.cloudflare.hours', { count: Math.floor(value * 10) / 10 });
  if (k === 'workers_cpu_ms') return t('costs.cloudflare.cpuMs', { value: f.countNoun(value) });
  // Operations and requests are whole: an account less our share can leave a fraction (779.1)
  return f.count(Math.round(value));
}

/** The allowance as the Included column shows it: per day for Workers AI, else the month's. */
function allowance(line: CostCloudflareLine, t: Translator, f: OpsFormats): string {
  if (line.perDay) return t('costs.cloudflare.perDay', { value: usage(line, CF_METERS[line.key]?.included ?? 0, t, f) });
  return usage(line, line.included, t, f);
}

/** Why a line is $0 or carries a caveat: no source of ours, not billed, estimated, a daily allowance. */
function lineNote(line: CostCloudflareLine, t: Translator, f: OpsFormats): string | null {
  if (!line.billed) return t('costs.cloudflare.notBilled');
  // The allowance as the Included column shows it, so the note and the row use one form
  if (line.source === 'none') return t(`costs.cloudflare.none.${line.key}` as never, { allowance: usage(line, line.included, t, f) } as never);
  const notes = [line.source === 'estimated' ? t('costs.cloudflare.estimated') : null, line.perDay ? t('costs.cloudflare.perDayNote') : null, wholeUnits(line, t, f)].filter(Boolean);
  return notes.length ? notes.join(' ') : null;
}

/**
 * Cloudflare bills each started unit past the allowance (the invoice charged 0.62M KV writes as
 * 1M), so a small overage reads high. Say so with the line's numbers.
 */
export function wholeUnits(line: CostCloudflareLine, t: Translator, f: OpsFormats): string | null {
  const meter = CF_METERS[line.key];
  if (!meter || line.billable <= 0 || meter.unit === 1) return null;
  const units = Math.ceil(line.billable / meter.unit - 1e-9);
  // Worth saying when it shows: billed above list, or charged for half again what was used past the
  // allowance (1.1K past 1M reads as "Used 1M, Included 1M" yet bills a whole million)
  if (line.cost <= line.listCost && units * meter.unit < 1.5 * line.billable) return null;
  return t('costs.cloudflare.wholeUnits', { billable: usage(line, line.billable, t, f), charged: usage(line, units * meter.unit, t, f) });
}

/** The products the invoice lines are grouped under, in the bill's order of weight; the rest under "Other". */
const GROUPS = ['containers', 'workers', 'r2', 'queues', 'durable_objects', 'kv', 'd1', 'workers_ai'] as const;
type Group = (typeof GROUPS)[number] | 'other';
const groupOf = (key: CfMeterKey): Group => GROUPS.find((g) => (CF_PRODUCT_METERS[g] as readonly string[]).includes(key)) ?? 'other';

export interface AllowanceUse {
  /** How far through the month's included amount: the whole account's when known, else ours. */
  share: number;
  basis: 'account' | 'ours';
}

/** How far through its allowance a line is this month (the account's usage when Cloudflare gave it: the allowance is the account's). */
export function allowanceUse(line: CostCloudflareLine): AllowanceUse | null {
  if (line.included <= 0) return null;
  const account = typeof line.account === 'number' ? line.account : null;
  return { share: Math.max(0, (account ?? line.used) / line.included), basis: account !== null ? 'account' : 'ours' };
}

/** The whole account's figure and, beside it, the other projects' part (account − ours). */
function AccountCell({ line, t, f }: Common & { line: CostCloudflareLine }) {
  if (typeof line.account !== 'number') return <span className="text-fg-muted">—</span>;
  const gap = line.account - line.used;
  // A gap too small to show in the line's unit (0.0012 GB-month reads "0 GB-month") counts as none
  const tiny = Math.abs(gap) <= Math.max(1e-6, line.account * 0.0005) || usage(line, Math.abs(gap), t, f) === usage(line, 0, t, f);
  return (
    <>
      <span className="block tabular-nums text-fg whitespace-nowrap">{usage(line, line.account, t, f)}</span>
      <span className="block text-xs text-fg-muted" data-testid="costs-cf-gap">
        {tiny ? t('costs.cloudflare.gapNone') : gap > 0 ? t('costs.cloudflare.gapOthers', { value: usage(line, gap, t, f) }) : t('costs.cloudflare.gapAbove', { value: usage(line, -gap, t, f) })}
      </span>
    </>
  );
}

/** The allowance, a bar of how much of it the month used, and that share in words. */
function IncludedCell({ line, t, f, align = 'end' }: Common & { line: CostCloudflareLine; align?: 'end' | 'start' }) {
  const use = allowanceUse(line);
  const past = use ? Math.min(1, use.share) : 1;
  const over = use ? use.share > 1 : false;
  return (
    <>
      <span className="block tabular-nums text-fg-muted whitespace-nowrap">{allowance(line, t, f)}</span>
      {/* How much of the allowance is used: past it, the meter bills */}
      <Tip
        help="costs.allowance-bar"
        icon
        detail={use ? t(use.basis === 'account' ? 'costs.cloudflare.usedShareAccount' : 'costs.cloudflare.usedShareOurs', { value: f.percent(Math.floor(use.share * 1000) / 1000) }) : allowance(line, t, f)}
        className={`cost-bar-track mt-1 block h-1 w-20 overflow-hidden ${align === 'end' ? 'ms-auto' : ''}`}
      >
        <span aria-hidden="true" className="block h-full" style={{ width: `${past * 100}%`, background: over ? 'var(--danger-fg)' : past >= 0.8 ? 'var(--warning-fg)' : 'var(--success-fg)' }} />
      </Tip>
      {use && (
        <span className={`mt-0.5 block text-xs tabular-nums ${over ? 'text-danger-fg' : use.share >= 0.8 ? 'text-warning-fg' : 'text-fg-muted'}`} data-testid="costs-cf-allowance" data-basis={use.basis}>
          {/* Far past the allowance a percentage reads badly (7,455% used), so it says how many times over;
              just past it, "1× the included amount" would hide that it bills, so it stays a percentage */}
          {use.share >= 1.5
            ? t(use.basis === 'account' ? 'costs.cloudflare.overShareAccount' : 'costs.cloudflare.overShareOurs', { value: f.gb(Math.floor(use.share * 10) / 10) })
            : t(use.basis === 'account' ? 'costs.cloudflare.usedShareAccount' : 'costs.cloudflare.usedShareOurs', { value: f.percent(Math.floor(use.share * 1000) / 1000) })}
        </span>
      )}
    </>
  );
}

/** Whether the whole account's figures are in, and if not why: said plainly, never hidden. */
function AccountNotice({ d, t, f }: Common & { d: CostsDashboard }) {
  const a = d.cloudflare.account;
  const access = a?.access ?? 'unknown';
  if (access === 'ok') {
    return (
      <p className="mt-2 text-sm text-fg-muted" data-testid="costs-cf-account" data-access="ok">
        {a?.at ? t('costs.cloudflare.accountAsOf', { time: f.time(a.at) }) : t('costs.cloudflare.accountOk')}
      </p>
    );
  }
  return (
    <p className="cost-note mt-2 px-4 py-3 text-sm text-fg" data-tone="warning" data-testid="costs-cf-account" data-access={access}>
      {t(access === 'no_billing_read' ? 'costs.cloudflare.accountNoAccess' : access === 'unavailable' ? 'costs.cloudflare.accountUnavailable' : 'costs.cloudflare.accountUnknown')}
    </p>
  );
}

function daysInMonthOf(month: string | undefined): number {
  const m = /^(\d{4})-(\d{2})$/.exec(month ?? '');
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate() : 30;
}

function AccountBillingTable({ d, t, f }: Common & { d: CostsDashboard }) {
  const bill = d.cloudflare.account?.bill;
  if (!bill) return <p className="cost-note px-4 py-3 text-sm text-fg">{t('costs.cloudflare.billingMissing')}</p>;
  const allowances = new Map(d.cloudflare.account?.allowances?.map((line) => [line.key, line]));
  const total = bill.lines.every((line) => line.cost !== null)
    ? bill.lines.reduce((sum, line) => sum + (line.cost ?? 0), 0)
    : null;
  const money = (value: number | null) => value === null || !bill.currency ? '—' : bill.currency === 'USD' ? f.usd(value) : `${f.gb(value)} ${bill.currency}`;
  return (
    <HelpCard help="costs.billing" className="cost-panel min-w-0 p-5 sm:p-6" aria-labelledby="costs-billing-title">
      <h2 id="costs-billing-title" className={sectionTitle}>{t('costs.cloudflare.billingTitle')}</h2>
      <p className={sectionNote}>{t('costs.cloudflare.billingPeriod', { start: f.day(bill.start), end: f.day(new Date(Date.parse(bill.end) - 1).toISOString()) })}</p>
      {bill.analyticsCycleDay !== undefined && <p className={sectionNote}>{t('costs.cloudflare.billingAnalytics')}</p>}
      <div className="relative mt-4 overflow-x-auto" tabIndex={0} role="region" aria-labelledby="costs-billing-title">
        <table className="w-full text-start text-sm">
          <thead className="text-fg-muted">
            <tr>
              <th scope="col" className={th}>{t('costs.cloudflare.meter')}</th>
              <th scope="col" className={th}>{t('costs.cloudflare.used')}</th>
              <th scope="col" className={th}>{t('costs.cloudflare.billingBillable')}</th>
              <th scope="col" className={th}>{t('costs.cloudflare.billingCost')}</th>
            </tr>
          </thead>
          <tbody>
            {bill.lines.map((line) => {
              const key = line.meter;
              const meter = key ? CF_METERS[key] : null;
              const amount = key ? usage({ key }, toMeterUnit(key, line.used, line.unit), t, f) : `${f.gb(line.used)} ${line.unit ?? ''}`;
              const included = key && meter ? usage({ key }, meter.included, t, f) : null;
              const perDay = meter && (meter as { perDay?: boolean }).perDay;
              const use = key ? allowances.get(key) : undefined;
              return (
                <tr key={line.id}>
                  <th scope="row" className="px-3 py-2 text-start font-medium text-fg">
                    <bdi>{key ? t(`costs.cloudflare.meters.${key}`) : line.name}</bdi>
                    {included && <span className="block text-xs text-fg-muted">{t('costs.cloudflare.billingIncluded', { value: perDay ? t('costs.cloudflare.perDay', { value: included }) : included })}</span>}
                  </th>
                  <td className="px-3 py-2 tabular-nums">
                    <bdi>{amount}</bdi>
                    {use && use.included > 0 && (
                      <span className="mt-1 block text-xs text-fg-muted">
                        {t('costs.cloudflare.billingShare', { share: f.percent(use.used / use.included), cost: f.usd(use.projectedCost) })}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 tabular-nums"><bdi>{line.billable === null ? '—' : `${f.gb(line.billable)} ${line.pricingUnit ?? ''}`}</bdi></td>
                  <td className="px-3 py-2 tabular-nums"><bdi>{money(line.cost)}</bdi></td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr><th scope="row" colSpan={3} className="px-3 py-2 text-start">{t('costs.cloudflare.billingTotal')}</th><td className="px-3 py-2 font-semibold tabular-nums"><CellValue value={money(total)} /></td></tr>
          </tfoot>
        </table>
      </div>
    </HelpCard>
  );
}

export function CloudflarePanel({ d, t, f }: Common & { d: CostsDashboard }) {
  const cf = d.cloudflare;
  const order = (a: CostCloudflareLine, b: CostCloudflareLine) =>
    b.cost - a.cost || b.listCost - a.listCost || Number(a.source === 'none') - Number(b.source === 'none') || (b.account ?? b.used) / (b.included || 1) - (a.account ?? a.used) / (a.included || 1);
  const groups = [...GROUPS, 'other' as const]
    .map((g) => ({ group: g, lines: cf.lines.filter((l) => groupOf(l.key) === g).sort(order) }))
    .filter((g) => g.lines.length > 0)
    .map((g) => ({ ...g, cost: g.lines.reduce((sum, l) => sum + l.cost, 0) }));
  const groupName = (g: Group) => (g === 'other' ? t('costs.cloudflare.groupOther') : t(`costs.products.${g}`));
  // The whole account at the same billed rates, when Cloudflare gave its usage (per-day meters billed per day)
  const hasAccount = cf.account?.access === 'ok' && cf.lines.some((l) => typeof l.account === 'number');
  const billOpts = { daysInMonth: daysInMonthOf(d.budget?.month), daily: cf.account?.daily };
  const accountBilled = hasAccount ? Math.round(cf.lines.reduce((sum, l) => sum + (typeof l.account === 'number' ? billLine(l.key, l.account, billOpts).cost : 0), 0) * 100) / 100 : null;
  return (
    <>
    <AccountBillingTable d={d} t={t} f={f} />
    <HelpCard help="costs.cloudflare" id="cloudflare" className="cost-panel min-w-0 scroll-mt-6 p-5 sm:p-6" aria-labelledby="costs-cf-title" data-testid="costs-cloudflare">
      <h2 id="costs-cf-title" className={sectionTitle}>{t('costs.cloudflare.projectTitle')}</h2>
      <p className={sectionNote}>{t('costs.cloudflare.note')}</p>

      <dl className={`mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 ${accountBilled !== null ? 'xl:grid-cols-4' : 'xl:grid-cols-3'}`}>
        <HelpCard as="div" dl help="costs.cf-billed" className="cost-tile p-4">
          <dt className="text-sm text-fg-muted">{t('costs.cloudflare.billedMtd')}</dt>
          <dd className="mt-1 text-2xl font-semibold text-fg tabular-nums" data-testid="costs-cf-billed">{f.usd(cf.billedMtd)}</dd>
          <dd className="mt-1 text-xs text-fg-muted">{t('costs.cloudflare.billedSub')}</dd>
        </HelpCard>
        <HelpCard as="div" dl help="costs.cf-list" className="cost-tile p-4">
          <dt className="text-sm text-fg-muted">{t('costs.cloudflare.listMtd')}</dt>
          <dd className="mt-1 text-2xl font-semibold text-fg-muted tabular-nums" data-testid="costs-cf-list">{f.usd(cf.listMtd)}</dd>
          <dd className="mt-1 text-xs text-fg-muted">{t('costs.cloudflare.listSub')}</dd>
        </HelpCard>
        <HelpCard as="div" dl help="costs.cf-projected" className="cost-tile p-4">
          <dt className="text-sm text-fg-muted">{t('costs.cloudflare.billedProjected')}</dt>
          <dd className="mt-1 text-2xl font-semibold text-fg tabular-nums" data-testid="costs-cf-projected">{f.usd(cf.billedProjected)}</dd>
          <dd className="mt-1 text-xs text-fg-muted">{t('costs.cloudflare.projectedSub')}</dd>
        </HelpCard>
        {accountBilled !== null && (
          <HelpCard as="div" dl help="costs.cf-account" className="cost-tile p-4">
            <dt className="text-sm text-fg-muted">{t('costs.cloudflare.accountBilled')}</dt>
            <dd className="mt-1 text-2xl font-semibold text-fg tabular-nums" data-testid="costs-cf-account-billed">{f.usd(accountBilled)}</dd>
            <dd className="mt-1 text-xs text-fg-muted">{t('costs.cloudflare.accountBilledSub', { value: f.usd(Math.max(0, accountBilled - cf.billedMtd)) })}</dd>
          </HelpCard>
        )}
      </dl>

      <p className="cost-note mt-4 px-4 py-3 text-sm text-fg" data-testid="costs-cf-shared">{t('costs.cloudflare.shared')}</p>
      <AccountNotice d={d} t={t} f={f} />

      {/* Phones: one card per line, under its product */}
      <div className="mt-4 space-y-4 sm:hidden" data-testid="costs-cf-cards">
        {groups.map((g) => (
          <section key={g.group} aria-label={groupName(g.group)}>
            <h3 className="flex items-baseline justify-between gap-3 text-sm font-semibold text-fg">
              <bdi>{groupName(g.group)}</bdi>
              <span className="tabular-nums">{f.usd(g.cost)}</span>
            </h3>
            <ul className="mt-2 space-y-2">
              {g.lines.map((l) => {
                const note = lineNote(l, t, f);
                return (
                  <li key={l.key} className="cost-tile p-3" data-meter={l.key}>
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="font-medium text-fg"><bdi>{t(`costs.cloudflare.meters.${l.key}`)}</bdi></span>
                      <span className="font-semibold text-fg tabular-nums">{f.usd(l.cost)}</span>
                    </div>
                    <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                      <div><dt className="text-fg-muted">{t('costs.cloudflare.used')}</dt><dd className="text-fg tabular-nums">{usage(l, l.used, t, f)}</dd></div>
                      <div><dt className="text-fg-muted">{t('costs.cloudflare.account')}</dt><dd><AccountCell line={l} t={t} f={f} /></dd></div>
                      <div><dt className="text-fg-muted">{t('costs.cloudflare.included')}</dt><dd><IncludedCell line={l} t={t} f={f} align="start" /></dd></div>
                      <div><dt className="text-fg-muted">{t('costs.cloudflare.list')}</dt><dd className="text-fg tabular-nums">{f.usd(l.listCost)}</dd><dt className="mt-1 text-fg-muted">{t('costs.cloudflare.projected')}</dt><dd className="text-fg tabular-nums">{f.usd(l.projectedCost)}</dd></div>
                    </dl>
                    {note && <p className="mt-2 text-xs text-balance text-fg-muted">{note}</p>}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>

      <div className="relative -mx-3 mt-4 hidden overflow-x-auto sm:block focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" tabIndex={0} role="region" aria-label={t('costs.cloudflare.title')}>
        <table className="w-full min-w-[52rem] text-sm" data-testid="costs-cf-lines">
          <caption className="sr-only">{t('costs.cloudflare.title')}</caption>
          <thead>
            <tr className="text-fg-muted">
              <th scope="col" className={`${th} text-start`}>{t('costs.cloudflare.meter')}</th>
              <th scope="col" className={`${th} text-end`}>{t('costs.cloudflare.used')}</th>
              <th scope="col" className={`${th} text-end`}>{t('costs.cloudflare.account')}</th>
              <th scope="col" className={`${th} text-end`}>{t('costs.cloudflare.included')}</th>
              <th scope="col" className={`${th} text-end`}>{t('costs.cloudflare.list')}</th>
              {/* Billed with the month-end figure under it: seven columns did not fit in Arabic at 1280 */}
              <th scope="col" className={`${th} text-end`}>
                <span className="block">{t('costs.cloudflare.billed')}</span>
                <span className="block text-xs font-normal">{t('costs.cloudflare.projected')}</span>
              </th>
            </tr>
          </thead>
          {groups.map((g) => (
            <tbody key={g.group} data-testid="costs-cf-group" data-group={g.group}>
              <tr className="border-t border-border">
                <th scope="colgroup" colSpan={5} className="px-3 pt-4 pb-1 text-start text-xs font-semibold tracking-wide text-fg-muted uppercase"><bdi>{groupName(g.group)}</bdi></th>
                <td className="px-3 pt-4 pb-1 text-end text-xs font-semibold tabular-nums text-fg-muted"><CellValue value={f.usd(g.cost)} /></td>
              </tr>
              {g.lines.map((l) => {
                const note = lineNote(l, t, f);
                return (
                  <tr key={l.key} className="border-t border-border/60" data-testid="costs-cf-line" data-meter={l.key} data-source={l.source}>
                    <th scope="row" className="px-3 py-2.5 text-start font-normal">
                      <span className="block font-medium text-fg"><bdi>{t(`costs.cloudflare.meters.${l.key}`)}</bdi></span>
                      {note && <span className="block max-w-sm text-xs text-balance text-fg-muted">{note}</span>}
                    </th>
                    <td className="px-3 py-2.5 text-end tabular-nums text-fg whitespace-nowrap"><CellValue value={usage(l, l.used, t, f)} /></td>
                    <td className="px-3 py-2.5 text-end"><AccountCell line={l} t={t} f={f} /></td>
                    <td className="px-3 py-2.5 text-end"><IncludedCell line={l} t={t} f={f} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg-muted"><CellValue value={f.usd(l.listCost)} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap">
                      <span className="block font-medium text-fg">{f.usd(l.cost)}</span>
                      <span className="block text-xs text-fg-muted" data-testid="costs-cf-line-projected">{f.usd(l.projectedCost)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          ))}
        </table>
      </div>

      {(cf.account?.other.length ?? 0) > 0 && (
        <div className="mt-4" data-testid="costs-cf-other">
          <h3 className="text-sm font-semibold text-fg">{t('costs.cloudflare.otherTitle')}</h3>
          <p className="mt-1 text-xs text-fg-muted">{t('costs.cloudflare.otherNote')}</p>
          <ul className="mt-2 grid gap-2 sm:grid-cols-2">
            {cf.account!.other.map((o) => (
              <li key={o.name} className="cost-tile flex items-baseline justify-between gap-3 px-3 py-2 text-sm">
                <bdi className="min-w-0 text-fg">{o.name}</bdi>
                <span className="shrink-0 tabular-nums text-fg-muted">{f.count(o.quantity)}{o.unit ? <> <bdi>{o.unit}</bdi></> : null}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </HelpCard>
    <ContainersPanel d={d} t={t} f={f} />
    </>
  );
}

const ENVS = ['production', 'stage', 'qa'] as const;

/** The media transcoder per environment and application: CPU, memory, disk and egress this month, at list price. */
export function ContainersPanel({ d, t, f }: Common & { d: CostsDashboard }) {
  const apps = d.containers?.apps ?? [];
  const byEnv = ENVS.map((env) => ({ env, usd: apps.filter((a) => a.env === env).reduce((sum, a) => sum + a.listUsd, 0) }));
  const gb = (v: number) => t('costs.cloudflare.gbAmount', { value: f.gb(v) });
  const egressElsewhere = (a: CostContainerApp) => a.egressGb.oc_kr_tw + a.egressGb.other;
  return (
    <HelpCard help="costs.containers" id="containers" className="cost-panel min-w-0 scroll-mt-6 p-5 sm:p-6" aria-labelledby="costs-containers-title" data-testid="costs-containers">
      <h2 id="costs-containers-title" className={sectionTitle}>{t('costs.containers.title')}</h2>
      <p className={sectionNote}>{t('costs.containers.note')}</p>
      {apps.length === 0 ? (
        <p className="cost-tile mt-4 px-3 py-4 text-sm text-fg-muted" data-testid="costs-containers-empty" data-help-exempt="the empty state of the Containers card">{t('costs.containers.empty')}</p>
      ) : (
        <>
          <dl className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {byEnv.map((e) => (
              <HelpCard as="div" dl help="costs.containers-env" key={e.env} className="cost-tile p-4" data-testid="costs-containers-env" data-env={e.env}>
                <Tip as="dt" help="costs.env-colours" className="inline-flex items-center gap-1.5 text-sm text-fg-muted">
                  <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: TREND_COLOR[e.env] }} />
                  {t(`costs.envs.${e.env}`)}
                </Tip>
                <dd className="mt-1 text-xl font-semibold text-fg tabular-nums">{f.usd(e.usd)}</dd>
              </HelpCard>
            ))}
          </dl>
          <ul className="mt-4 space-y-3 sm:hidden" data-testid="costs-containers-cards">
            {apps.map((a) => (
              <li key={a.app} className="cost-tile p-3 text-sm" data-testid="costs-container-card" data-env={a.env}>
                {/* The name has the card's whole width (the three apps differ only at the end); env and price under it */}
                <p className="min-w-0 font-medium text-fg"><TruncatedName name={a.app} /></p>
                <p className="mt-1 flex items-baseline justify-between gap-2">
                  <Tip help="costs.env-colours" className="inline-flex items-center gap-1.5 text-fg-muted">
                    <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: TREND_COLOR[a.env] }} />
                    {t(`costs.envs.${a.env}`)}
                  </Tip>
                  <span className="shrink-0 font-medium tabular-nums text-fg">{f.usd(a.listUsd)}</span>
                </p>
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                  <div><dt className="text-fg-muted">{t('costs.containers.cpu')}</dt><dd className="tabular-nums text-fg">{usage({ key: 'containers_vcpu_s' }, a.vcpuS, t, f)}</dd></div>
                  <div><dt className="text-fg-muted">{t('costs.containers.memory')}</dt><dd className="tabular-nums text-fg">{usage({ key: 'containers_memory_gib_s' }, a.memoryGibS, t, f)}</dd></div>
                  <div><dt className="text-fg-muted">{t('costs.containers.disk')}</dt><dd className="tabular-nums text-fg">{usage({ key: 'containers_disk_gb_s' }, a.diskGbS, t, f)}</dd></div>
                  <div><dt className="text-fg-muted">{t('costs.containers.egressNaEu')}</dt><dd className="tabular-nums text-fg">{gb(a.egressGb.na_eu)}</dd></div>
                  <div><dt className="text-fg-muted">{t('costs.containers.egressElsewhere')}</dt><dd className="tabular-nums text-fg">{gb(egressElsewhere(a))}</dd></div>
                </dl>
              </li>
            ))}
          </ul>
          <div className="relative -mx-3 mt-4 hidden overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:block" tabIndex={0} role="region" aria-label={t('costs.containers.title')}>
            <table className="w-full min-w-[44rem] text-sm" data-testid="costs-containers-table">
              <caption className="sr-only">{t('costs.containers.title')}</caption>
              <thead>
                <tr className="align-bottom text-fg-muted">
                  <th scope="col" className={`${th} text-start`}>{t('costs.containers.app')}</th>
                  <th scope="col" className={`${th} text-end`}>{t('costs.containers.cpu')}<span className="block text-xs font-normal">{t('costs.containers.unitCpu')}</span></th>
                  <th scope="col" className={`${th} text-end`}>{t('costs.containers.memory')}<span className="block text-xs font-normal">{t('costs.containers.unitMemory')}</span></th>
                  <th scope="col" className={`${th} text-end`}>{t('costs.containers.disk')}<span className="block text-xs font-normal">{t('costs.containers.unitDisk')}</span></th>
                  <th scope="col" className="min-w-[8rem] px-3 py-2 align-bottom text-end font-medium">{t('costs.containers.egressNaEu')}<span className="block text-xs font-normal">{t('costs.containers.unitEgress')}</span></th>
                  <th scope="col" className="min-w-[8rem] px-3 py-2 align-bottom text-end font-medium">{t('costs.containers.egressElsewhere')}<span className="block text-xs font-normal">{t('costs.containers.unitEgress')}</span></th>
                  <th scope="col" className={`${th} text-end`}>{t('costs.cloudflare.list')}</th>
                </tr>
              </thead>
              <tbody>
                {apps.map((a) => (
                  <tr key={a.app} className="border-t border-border" data-testid="costs-container-row" data-env={a.env}>
                    {/* The environment under the name: one column fewer, so the table fits in Arabic */}
                    <th scope="row" className="w-full min-w-[10rem] max-w-0 px-3 py-2.5 text-start font-normal text-fg">
                      <TruncatedName name={a.app} />
                      <Tip className="mt-0.5 flex w-fit items-center gap-1.5 whitespace-nowrap text-xs text-fg-muted" help="costs.env-colours">
                        <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: TREND_COLOR[a.env] }} />
                        {t(`costs.envs.${a.env}`)}
                      </Tip>
                    </th>
                    {/* Numbers only: the unit is in the column's header */}
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg"><CellValue value={f.countNoun(a.vcpuS)} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg"><CellValue value={f.countNoun(a.memoryGibS)} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg"><CellValue value={f.countNoun(a.diskGbS)} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg"><CellValue value={f.gb(a.egressGb.na_eu)} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg"><CellValue value={f.gb(egressElsewhere(a))} /></td>
                    <td className="px-3 py-2.5 text-end font-medium tabular-nums whitespace-nowrap text-fg"><CellValue value={f.usd(a.listUsd)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-balance text-fg-muted">{t('costs.containers.egressNote')}</p>
        </>
      )}
    </HelpCard>
  );
}

export function DriversSection({ d, t, f, env = 'all', view = 'resource' }: Common & { d: CostsDashboard; env?: TrendEnv; view?: TrendView }) {
  const rows = driversFor(d, env);
  const spikes = spikesFor(d, env);
  const envName = env === 'all' ? '' : t(`costs.envs.${env}`);
  return (
    <HelpCard help="costs.drivers" id="drivers" className="cost-panel min-w-0 scroll-mt-6 p-5 sm:p-6" aria-labelledby="costs-drivers-title" data-testid="costs-drivers" data-env={env} data-view={view}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="max-w-3xl">
          <h2 id="costs-drivers-title" className={sectionTitle}>{t('costs.drivers.title')}</h2>
          <p className={sectionNote}>{t('costs.drivers.note')}</p>
        </div>
        {spikes.length > 0 && (
          <Link href="/errors" className={`${linkClass} text-sm`} data-testid="costs-drivers-jumps">{t('costs.drivers.jumpsOpen', { count: spikes.length })}</Link>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="cost-tile mt-4 px-3 py-4 text-sm text-fg-muted" data-testid="costs-drivers-empty" data-help-exempt="the empty state of the Biggest drivers card">{env === 'all' ? t('costs.drivers.empty') : t('costs.trendViews.driversEmptyEnv', { env: envName })}</p>
      ) : view === 'type' ? (
        <DriverGroups groups={groupByKind(rows)} by="type" label={(k) => t(`costs.trendViews.kinds.${k}`)} color={(k) => KIND_COLOR[k]} colours="costs.type-colours" t={t} f={f} />
      ) : view === 'env' ? (
        <DriverGroups groups={groupByEnv(rows)} by="env" label={(k) => t(`costs.envs.${k}`)} color={(k) => TREND_COLOR[k]} colours="costs.env-colours" t={t} f={f} />
      ) : (
        <DriverList rows={rows} label={t('costs.drivers.title')} testId="costs-drivers" t={t} f={f} />
      )}
    </HelpCard>
  );
}

/** Each resource: a labelled card on phones, a row of the five-column table from sm up. */
function DriverList({ rows, label, testId, nested = false, t, f }: Common & { rows: CostDriver[]; label: string; testId: string; nested?: boolean }) {
  return (
        <>
        {/* Phones: one card per resource, every figure labelled; the five-column table needs ~40rem */}
        <ul className="mt-4 space-y-3 sm:hidden" data-testid={`${testId}-cards`}>
          {rows.map((r) => (
            <li key={r.id} className="cost-tile p-3 text-sm" data-testid="costs-driver-card" data-env={r.env}>
              {/* The name on one line, never broken at its hyphens; too long, it ends in an ellipsis (full on tap) */}
              <p className="flex min-w-0 items-baseline gap-2 font-medium text-fg">
                <span className="min-w-0"><TruncatedName name={r.name} /></span>
                <span className="shrink-0 text-xs font-normal text-fg-muted"><bdi>{t(`operations.tabs.${r.kind}`)}</bdi></span>
              </p>
              <Tip as="p" help="costs.env-colours" className="mt-1 inline-flex items-center gap-1.5 text-fg-muted">
                <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: TREND_COLOR[r.env] }} />
                {t(`costs.envs.${r.env}`)}
              </Tip>
              {r.spike && (
                <p className="mt-2">
                  <Tip help="costs.jump" className="inline-block rounded-full border border-danger-border bg-danger-bg px-2 py-0.5 text-xs text-danger-fg">
                    {t('costs.drivers.jump', { value: f.usd(r.spike.cost), baseline: f.usd(r.spike.baseline) })}
                  </Tip>
                </p>
              )}
              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2">
                <div>
                  <dt className="text-xs text-fg-muted">{t('costs.drivers.mtd')}</dt>
                  <dd className="tabular-nums text-fg">{f.usd(r.mtdUsd)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-fg-muted">{t('costs.drivers.idle')}</dt>
                  <dd className="tabular-nums text-fg-muted">{t('costs.drivers.perMonth', { value: f.usd(r.idleMonthlyUsd) })}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-xs text-fg-muted">{t('costs.drivers.last14')}</dt>
                  <dd><Spark daily={r.daily} color={TREND_COLOR[r.env]} f={f} sep={t('common.sep')} /></dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
        <div className={`relative mt-4 hidden overflow-x-auto ${nested ? '' : '-mx-3 '} focus:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:block`} tabIndex={0} role="region" aria-label={label}>
          <table className="w-full min-w-[40rem] text-sm" data-testid={`${testId}-table`}>
            <caption className="sr-only">{label}</caption>
            <thead>
              <tr className="text-fg-muted">
                <th scope="col" className={`${th} text-start`}>{t('costs.drivers.name')}</th>
                <th scope="col" className={`${th} text-start`}>{t('costs.drivers.env')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.drivers.mtd')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.drivers.idle')}</th>
                <th scope="col" className={`${th} text-end`}>{t('costs.drivers.last14')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                return (
                  <tr key={r.id} className="border-t border-border" data-testid="costs-driver-row" data-env={r.env}>
                    {/* The name takes the row's spare width on one line (w-full max-w-0), never broken at its hyphens;
                        isolated (dir=ltr) so a Latin name and a Latin kind label never merge into one run in Arabic */}
                    <th scope="row" className="w-full max-w-0 px-3 py-2.5 text-start font-normal text-fg">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <span className="min-w-0"><TruncatedName name={r.name} /></span>
                        <span className="shrink-0 text-xs text-fg-muted"><bdi>{t(`operations.tabs.${r.kind}`)}</bdi></span>
                      </div>
                      {r.spike && (
                        <Tip help="costs.jump" className="mt-1 inline-block rounded-full border border-danger-border bg-danger-bg px-2 py-0.5 text-xs text-danger-fg" data-testid="costs-driver-spike">
                          {t('costs.drivers.jump', { value: f.usd(r.spike.cost), baseline: f.usd(r.spike.baseline) })}
                        </Tip>
                      )}
                    </th>
                    <td className="px-3 py-2.5">
                      <Tip help="costs.env-colours" className="inline-flex items-center gap-1.5 whitespace-nowrap text-fg-muted">
                        <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: TREND_COLOR[r.env] }} />
                        {t(`costs.envs.${r.env}`)}
                      </Tip>
                    </td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg"><CellValue value={f.usd(r.mtdUsd)} /></td>
                    <td className="px-3 py-2.5 text-end tabular-nums whitespace-nowrap text-fg-muted"><CellValue value={t('costs.drivers.perMonth', { value: f.usd(r.idleMonthlyUsd) })} /></td>
                    <td className="px-3 py-2.5 text-end">
                      <Spark daily={r.daily} color={TREND_COLOR[r.env]} f={f} sep={t('common.sep')} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
  );
}

/**
 * Resources grouped (by type or by environment), Azure's "group by": each group shows its colour, count,
 * month so far, idle floor, open jumps and its 14 days summed, and a disclosure below opens onto the
 * group's resources as By resource lists them (cards on phones, the table from sm up). The figures sit
 * outside the disclosure's summary: their tooltips cannot sit inside its button.
 */
function DriverGroups<K extends string>({ groups, by, label, color, colours, t, f }: Common & { groups: DriverGroup<K>[]; by: 'type' | 'env'; label: (k: K) => string; color: (k: K) => string; colours: HelpId }) {
  return (
    <ul className="mt-4 space-y-3" data-testid="costs-driver-groups" data-group-by={by}>
      {groups.map((g) => (
        <li key={g.key} className="cost-tile" data-testid="costs-driver-group" data-group={g.key}>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 p-3 text-sm">
            <span className="flex min-w-0 flex-1 basis-56 items-center gap-2">
              <Tip help={colours} icon className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color(g.key) }} />
              <span className="min-w-0">
                <span className="block font-medium text-fg"><bdi>{label(g.key)}</bdi></span>
                <span className="block text-xs text-fg-muted" data-testid="costs-driver-group-count">
                  {t('costs.trendViews.count', { count: g.rows.length })}
                  {g.jumps > 0 && <span className="ms-2 text-danger-fg" data-testid="costs-driver-group-jumps">{t('costs.trendViews.groupJumps', { count: g.jumps })}</span>}
                </span>
              </span>
            </span>
            <span className="grid grid-cols-2 gap-x-5 gap-y-1 sm:flex sm:items-center">
              <span className="block min-w-0">
                <span className="block text-xs text-fg-muted">{t('costs.drivers.mtd')}</span>
                <span className="block tabular-nums whitespace-nowrap font-medium text-fg" data-testid="costs-driver-group-mtd">{f.usd(g.mtdUsd)}</span>
              </span>
              <span className="block min-w-0">
                <span className="block text-xs text-fg-muted">{t('costs.drivers.idle')}</span>
                <span className="block tabular-nums whitespace-nowrap text-fg-muted" data-testid="costs-driver-group-idle">{t('costs.drivers.perMonth', { value: f.usd(g.idleMonthlyUsd) })}</span>
              </span>
              <span className="col-span-2 block">
                <span className="block text-xs text-fg-muted">{t('costs.drivers.last14')}</span>
                <Spark daily={g.daily} color={color(g.key)} f={f} sep={t('common.sep')} />
              </span>
            </span>
          </div>
          <details className="group border-t border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded px-3 py-2 text-sm text-fg-muted hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus [&::-webkit-details-marker]:hidden" data-testid="costs-driver-group-summary">
              <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90 rtl:-scale-x-100">▸</span>
              {t('costs.trendViews.showResources', { count: g.rows.length })}
            </summary>
            <div className="px-3 pb-3">
              <DriverList rows={g.rows} label={label(g.key)} testId={`costs-driver-group-${g.key}`} nested t={t} f={f} />
            </div>
          </details>
        </li>
      ))}
    </ul>
  );
}

/**
 * A driver's (or a group's) last 14 days as bars in its colour. Each bar is a mark: hovered, focused
 * (arrow keys move along) or tapped, it shows its day and amount.
 */
function Spark({ daily, color, f }: { daily: CostDriver['daily']; color: string; f: OpsFormats; sep?: string }) {
  const max = Math.max(0, ...daily.values);
  return (
    <ChartTips as="span" help="costs.spark" className="inline-flex h-6 items-end gap-0.5">
      {daily.values.map((v, i) => {
        const tip = `${f.day(daily.days[i]!)}: ${f.usd(v)}`;
        return (
          <span
            key={daily.days[i]}
            role="img"
            aria-label={tip}
            data-tip={tip}
            tabIndex={i === 0 ? 0 : -1}
            className="w-1.5 rounded-t-sm"
            style={{ height: `${max > 0 && v > 0 ? Math.max(8, (v / max) * 100) : 4}%`, background: color, opacity: v > 0 ? 1 : 0.3 }}
          />
        );
      })}
    </ChartTips>
  );
}
