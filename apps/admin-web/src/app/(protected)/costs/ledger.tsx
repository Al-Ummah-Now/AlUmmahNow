import * as React from 'react';
import Link from '@/components/AppLink';
import {
  costFilterQuery,
  ledgerLinesFor,
  sumLedgerLines,
  CF_LEDGER_PRODUCTS,
  CF_METERS,
  CF_PERMISSIONS,
  COST_VENDORS,
  type CfLedgerProduct,
  type CfMeterKey,
  type CostAccess,
  type CostLedger,
  type CostLedgerLine,
  type CostMeterQuota,
  type CostProvenance,
  type CostVendor,
} from '@al-ummah/shared-types';
import { formatCount, type MessageKey, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import type { CostsDashboard } from '@/lib/api/costs-types';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { RelatedSettings, relatedHref, type RelatedSetting } from '@/components/costs/related';
import type { OpsFormats } from '../operations/model';
import { usage } from './details';
import { sectionNote, sectionTitle } from './sections';

/**
 * COSTS-ACCURACY (owner 2026-12-06): every vendor and Cloudflare product with its month to date, today and projection,
 * each labelled Final, Measured or Estimate, the days of the month, every meter against its allowance, the plans, and
 * "No access" with the credential and permission wherever a figure could not be read. A filter (?vendor=&product=)
 * picks one vendor or one Cloudflare product, and every figure here follows it.
 */

export interface CostFilter {
  vendor: CostVendor | null;
  product: CfLedgerProduct | null;
}

/** What the signed-in admin may open, for the related-settings links. */
export interface LedgerAccess {
  /** ops:manage: Connections, alert settings, plans */
  manage: boolean;
  /** Admin content settings: captions, AI moderation, categorize */
  content: boolean;
  /** media:manage: transcode troubleshooting */
  media: boolean;
}

interface Common {
  t: Translator;
  f: OpsFormats;
  locale: string;
}

/** A count with its noun: Arabic agrees the noun with the number and goes compact from 1,000 (Arabic number rule). */
const counted = (v: number, noun: 'message' | 'character' | 'day', key: MessageKey, t: Translator, f: OpsFormats, locale: string) =>
  locale.startsWith('ar') ? formatCount(Math.round(v), noun, locale as Locale, { compact: true }) : t(key, { value: f.countNoun(v) });

const PROV_TONE: Record<CostProvenance, 'good' | 'warn' | 'bad' | undefined> = { final: 'good', measured: undefined, estimate: 'warn', no_access: 'bad' };
/** Bar and legend colours: four hues that stay apart in every theme (accent and warning are both gold in Fawanees). */
const PROV_COLOR: Record<CostProvenance, string> = { final: 'var(--success-fg)', measured: 'var(--info-fg)', estimate: 'var(--warning-fg)', no_access: 'var(--danger-fg)' };
/** Credentials with a card under Connections; the rest (DeepL) live elsewhere. */
const CONNECTION_CREDENTIALS = new Set(['cloudflare', 'cloudflare_old', 'bunny', 'resend']);
const th = 'px-3 py-2 font-medium whitespace-nowrap';
const td = 'px-3 py-2 align-top';

export function ProvenanceBadge({ p, t, testId }: { p: CostProvenance; t: Translator; testId?: string }) {
  return (
    <span className="cost-pill whitespace-nowrap" data-tone={PROV_TONE[p]} data-provenance={p} data-testid={testId}>
      {t(`costs.ledger.prov.${p}`)}
    </span>
  );
}

const lineName = (l: Pick<CostLedgerLine, 'id'>, t: Translator) => t(`costs.ledger.lines.${l.id}`);

/** A meter's amount in its own unit (the Cloudflare panel's units; GB for a size, emails, characters). */
function amount(m: CostMeterQuota, v: number, t: Translator, f: OpsFormats, locale: string): string {
  if (m.key === 'resend_emails') return counted(v, 'message', 'costs.ledger.units.emails', t, f, locale);
  if (m.key === 'deepl_chars') return counted(v, 'character', 'costs.ledger.units.chars', t, f, locale);
  if (m.unit === 'gb' && m.key.endsWith('_storage_gb')) return t('costs.cloudflare.gbAmount', { value: Math.abs(v) >= 1000 ? f.countNoun(v) : f.gb(v) });
  if (m.key in CF_METERS) return usage({ key: m.key as CfMeterKey }, v, t, f);
  return f.count(Math.round(v));
}

const meterName = (m: CostMeterQuota, t: Translator) => (m.key in CF_METERS ? t(`costs.cloudflare.meters.${m.key as CfMeterKey}`) : t(`costs.ledger.meters.${m.key as 'resend_emails' | 'deepl_chars'}`));

// ---------------------------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------------------------

function FilterLink({ href, active, children, testId }: { href: string; active: boolean; children: React.ReactNode; testId: string }) {
  return (
    <Link
      href={href}
      scroll={false}
      aria-current={active ? 'page' : undefined}
      className={`cost-pill whitespace-nowrap no-underline ${active ? 'ring-2 ring-accent text-fg font-semibold' : 'text-fg-muted hover:text-fg'}`}
      data-testid={testId}
    >
      {children}
    </Link>
  );
}

export function CostFilterBar({ filter, t }: { filter: CostFilter; t: Translator }) {
  const at = (v: CostVendor | null, p: CfLedgerProduct | null = null) => `/costs${costFilterQuery(v, p)}#costs-ledger`;
  return (
    <nav aria-label={t('costs.ledger.filter.label')} className="space-y-2" data-testid="costs-filter">
      <ul className="flex flex-wrap gap-2">
        <li><FilterLink href={at(null)} active={!filter.vendor} testId="costs-filter-all">{t('costs.ledger.filter.all')}</FilterLink></li>
        {COST_VENDORS.map((v) => (
          <li key={v}><FilterLink href={at(v)} active={filter.vendor === v && !filter.product} testId={`costs-filter-${v}`}>{t(`costs.ledger.vendors.${v}`)}</FilterLink></li>
        ))}
      </ul>
      {filter.vendor === 'cloudflare' && (
        <ul className="flex flex-wrap gap-2 border-s-2 border-border ps-3" aria-label={t('costs.ledger.filter.products')} data-testid="costs-filter-products">
          {CF_LEDGER_PRODUCTS.map((p) => (
            <li key={p}><FilterLink href={at('cloudflare', p)} active={filter.product === p} testId={`costs-filter-product-${p}`}>{t(`costs.ledger.lines.${p}`)}</FilterLink></li>
          ))}
        </ul>
      )}
    </nav>
  );
}

// ---------------------------------------------------------------------------------------------
// No access
// ---------------------------------------------------------------------------------------------

function dayRange(days: string[], f: OpsFormats, t: Translator, locale: string): string {
  if (!days.length) return '';
  if (days.length === 1) return f.day(days[0]!);
  return t('costs.ledger.access.range', { from: f.day(days[0]!), to: f.day(days[days.length - 1]!), count: counted(days.length, 'day', 'costs.ledger.units.days', t, f, locale) });
}

/** One notice per credential and reason over the shown lines: "No access: <token>, <permission missing>". */
export function AccessNotices({ lines, t, f, locale, access }: Common & { lines: CostLedgerLine[]; access: LedgerAccess }) {
  const groups = new Map<string, CostAccess & { lines: string[] }>();
  for (const l of lines) {
    for (const a of l.access) {
      const key = `${a.credential}|${a.reason}|${a.permission}`;
      const g = groups.get(key) ?? { ...a, days: [], lines: [] };
      g.days = [...new Set([...g.days, ...a.days])].sort();
      if (!g.lines.includes(lineName(l, t))) g.lines.push(lineName(l, t));
      if (a.at && (!g.at || a.at > g.at)) g.at = a.at;
      groups.set(key, g);
    }
  }
  if (!groups.size) return null;
  return (
    <ul className="space-y-2" data-testid="costs-access">
      {[...groups.values()].map((g) => {
        const credential = g.credential ? t(`costs.ledger.credentials.${g.credential}`) : t('costs.ledger.credentials.unknown');
        const permission = g.permission ? CF_PERMISSIONS[g.permission] : '';
        const reason = t(`costs.ledger.reasons.${g.reason}`, { permission });
        const linkable = g.credential !== null && CONNECTION_CREDENTIALS.has(g.credential);
        const target: RelatedSetting | null = linkable
          ? { id: `connection-${g.credential}`, path: '/costs/settings', anchor: `connection-${g.credential}`, label: t('costs.ledger.access.fix', { credential }), allowed: access.manage, why: access.manage ? undefined : t('costs.ledger.access.superAdmin') }
          : g.credential === 'deepl'
            ? { id: 'deepl-key', path: '/captions-settings', anchor: 'translation-deepl', label: t('costs.ledger.related.deeplToggle'), allowed: access.content, why: t('costs.ledger.related.deeplKeyWhere') }
            : null;
        return (
          <li key={`${g.credential}-${g.reason}-${g.permission}`} role="alert" className="rounded border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg" data-testid={`costs-access-${g.credential ?? 'unknown'}`} data-reason={g.reason}>
            <p className="font-medium">
              {fillNodes(t('costs.ledger.access.title'), { credential: <bdi>{credential}</bdi>, reason: <bdi>{reason}</bdi> })}
            </p>
            <p className="mt-0.5 text-fg">
              {fillNodes(t(g.days.length ? 'costs.ledger.access.what' : 'costs.ledger.access.whatNoDays'), { lines: g.lines.join(t('costs.ledger.listSep')), days: dayRange(g.days, f, t, locale) })}
              {g.accountId && <> {fillNodes(t('costs.ledger.access.account'), { id: <span dir="ltr" className="font-mono text-xs">{g.accountId.length > 14 ? `${g.accountId.slice(0, 8)}…${g.accountId.slice(-6)}` : g.accountId}</span> })}</>}
              {g.at && <> {fillNodes(t('costs.ledger.access.at'), { time: <LocalTime value={g.at} withTime /> })}</>}
            </p>
            {target && (
              <p className="mt-1">
                {target.allowed ? (
                  <Link href={relatedHref(target.path, target.anchor)} className="font-medium text-accent underline underline-offset-2" data-testid={`costs-access-${g.credential}-link`}>{target.label}</Link>
                ) : (
                  <span className="text-fg" data-testid={`costs-access-${g.credential}-text`}>{target.label}</span>
                )}
                {target.why && <span className="text-fg-muted"> · {target.why}</span>}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------------
// Totals, days, lines, meters
// ---------------------------------------------------------------------------------------------

function Tile({ label, value, note, badge, testId }: { label: string; value: string; note?: React.ReactNode; badge: React.ReactNode; testId: string }) {
  return (
    <div className="cost-tile min-w-0 p-4" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-fg-muted">{label}</p>
        {badge}
      </div>
      <p className="mt-1 text-2xl font-bold tabular-nums text-fg [overflow-wrap:anywhere]" data-testid={`${testId}-value`}>{value.replace(/ /g, ' ')}</p>
      {note && <p className="mt-1 text-xs text-fg-muted">{note}</p>}
    </div>
  );
}

function DailyBars({ days, t, f }: Omit<Common, 'locale'> & { days: ReturnType<typeof sumLedgerLines>['days'] }) {
  const max = Math.max(0, ...days.map((d) => d.usd));
  return (
    <div className="flex h-28 items-end gap-0.5 sm:gap-1" role="img" aria-label={t('costs.ledger.daily.chartLabel', { count: days.length })} data-testid="costs-ledger-bars">
      {days.map((d) => {
        const h = max > 0 && d.usd > 0 ? Math.max(6, (d.usd / max) * 100) : 3;
        const color = PROV_COLOR[d.provenance];
        return (
          <span
            key={d.day}
            title={`${f.day(d.day)}: ${f.usd(d.usd)} · ${t(`costs.ledger.prov.${d.provenance}`)}${d.complete ? '' : ` · ${t('costs.ledger.daily.soFar')}`}`}
            className="min-w-0 flex-1 rounded-t-sm"
            style={{ height: `${h}%`, background: color, opacity: d.complete ? 1 : 0.55 }}
            data-day={d.day}
          />
        );
      })}
    </div>
  );
}

function DailyTable({ days, t, f }: Omit<Common, 'locale'> & { days: ReturnType<typeof sumLedgerLines>['days'] }) {
  return (
    <details className="mt-3" data-testid="costs-ledger-days">
      <summary className="cursor-pointer text-sm font-medium text-fg">{t('costs.ledger.daily.every', { count: days.length })}</summary>
      <ul className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2 xl:grid-cols-3">
        {[...days].reverse().map((d) => (
          <li key={d.day} className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border py-1" data-testid={`costs-ledger-day-${d.day}`}>
            <span className="text-fg">{f.day(d.day)}</span>
            <span className="flex flex-wrap items-center gap-2">
              <span className="tabular-nums text-fg">{f.usd(d.usd)}</span>
              <span className="text-xs text-fg-muted">{t(d.complete ? 'costs.ledger.daily.full' : 'costs.ledger.daily.soFar')}</span>
              <ProvenanceBadge p={d.provenance} t={t} />
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function LinesTable({ lines, t, f }: Omit<Common, 'locale'> & { lines: CostLedgerLine[] }) {
  const estimateNote = (l: CostLedgerLine) =>
    l.estimateMtd !== undefined ? <span className="block text-xs text-fg-muted" data-testid={`costs-line-${l.id}-estimate`}>{t('costs.ledger.estimateWas', { estimate: f.usd(l.estimateMtd), actual: f.usd(l.mtd) })}</span> : null;
  return (
    <>
      {/* Phone: one card per line, nothing scrolls sideways */}
      <ul className="space-y-2 sm:hidden" data-testid="costs-lines-list">
        {lines.map((l) => (
          <li key={l.id} className="cost-tile min-w-0 p-3" data-testid={`costs-line-${l.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-fg">{lineName(l, t)}</span>
              <ProvenanceBadge p={l.provenance} t={t} />
            </div>
            <dl className="mt-2 grid grid-cols-3 gap-2 text-sm">
              <div className="min-w-0"><dt className="text-xs text-fg-muted">{t('costs.ledger.mtd')}</dt><dd className="tabular-nums text-fg [overflow-wrap:anywhere]">{f.usd(l.mtd)}</dd></div>
              <div className="min-w-0"><dt className="text-xs text-fg-muted">{t('costs.ledger.today')}</dt><dd className="tabular-nums text-fg [overflow-wrap:anywhere]">{f.usd(l.today)}</dd></div>
              <div className="min-w-0"><dt className="text-xs text-fg-muted">{t('costs.ledger.projected')}</dt><dd className="tabular-nums text-fg [overflow-wrap:anywhere]">{f.usd(l.projected)}</dd></div>
            </dl>
            <p className="mt-1 text-xs text-fg-muted">{t(`costs.ledger.sources.${l.source}` as MessageKey)}</p>
            {estimateNote(l)}
          </li>
        ))}
      </ul>
      <div className="hidden sm:block">
        <table className="w-full table-fixed text-sm" data-testid="costs-lines-table">
          <thead className="text-start text-fg-muted">
            <tr>
              <th className={`${th} w-[30%] text-start`}>{t('costs.ledger.line')}</th>
              <th className={`${th} text-end`}>{t('costs.ledger.mtd')}</th>
              <th className={`${th} text-end`}>{t('costs.ledger.today')}</th>
              <th className={`${th} text-end`}>{t('costs.ledger.projected')}</th>
              <th className={`${th} w-[22%] text-start`}>{t('costs.ledger.provenance')}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id} className="border-t border-border" data-testid={`costs-line-${l.id}-row`}>
                <td className={td}>
                  <span className="block font-medium text-fg">{lineName(l, t)}</span>
                  <span className="block text-xs text-fg-muted">{t(`costs.ledger.sources.${l.source}` as MessageKey)}</span>
                  {estimateNote(l)}
                </td>
                <td className={`${td} text-end tabular-nums text-fg`}>{f.usd(l.mtd)}</td>
                <td className={`${td} text-end tabular-nums text-fg`}>{f.usd(l.today)}</td>
                <td className={`${td} text-end tabular-nums text-fg`}>{f.usd(l.projected)}</td>
                <td className={td}>
                  <span className="flex flex-wrap gap-1">
                    <ProvenanceBadge p={l.provenance} t={t} testId={`costs-line-${l.id}-provenance`} />
                    {l.todayProvenance !== l.provenance && <span className="text-xs text-fg-muted">{fillNodes(t('costs.ledger.todayIs'), { prov: t(`costs.ledger.prov.${l.todayProvenance}`) })}</span>}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function allowanceText(m: CostMeterQuota, t: Translator, f: OpsFormats, locale: string): string {
  if (m.included === null) return t('costs.ledger.quota.none');
  return t(`costs.ledger.quota.per.${m.period}`, { value: amount(m, m.included, t, f, locale) });
}

function QuotaRows({ lines, t, f, locale }: Common & { lines: CostLedgerLine[] }) {
  const rows = lines.flatMap((l) => l.meters.map((m) => ({ l, m })));
  if (!rows.length) return <p className={sectionNote}>{t('costs.ledger.quota.empty')}</p>;
  return (
    <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2" data-testid="costs-quotas">
      {rows.map(({ l, m }) => {
        const over = m.today ? m.today.overage > 0 : m.overage > 0;
        const share = m.included ? Math.min(1, (m.today ? m.today.used : m.used) / m.included) : null;
        return (
          <li key={`${l.id}-${m.key}`} className="cost-tile min-w-0 p-3" data-testid={`costs-quota-${m.key}`} data-period={m.period}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 font-medium text-fg [overflow-wrap:anywhere]"><bdi>{meterName(m, t)}</bdi></span>
              <ProvenanceBadge p={m.provenance} t={t} />
            </div>
            {share !== null && (
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
                <span className="block h-full rounded-full" style={{ width: `${Math.max(2, share * 100)}%`, background: over ? 'var(--danger-fg)' : share >= 0.8 ? 'var(--warning-fg)' : 'var(--accent)' }} />
              </div>
            )}
            <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
              <dt className="text-fg-muted">{t(m.unit === 'gb' && m.key.endsWith('_storage_gb') ? 'costs.ledger.quota.size' : 'costs.ledger.quota.usedMonth')}</dt>
              <dd className="min-w-0 text-end tabular-nums text-fg [overflow-wrap:anywhere]" data-testid={`costs-quota-${m.key}-used`}>{amount(m, m.used, t, f, locale)}</dd>
              {m.today && (
                <>
                  <dt className="text-fg-muted">{t('costs.ledger.quota.usedToday')}</dt>
                  <dd className="min-w-0 text-end tabular-nums text-fg [overflow-wrap:anywhere]" data-testid={`costs-quota-${m.key}-today`}>{amount(m, m.today.used, t, f, locale)}</dd>
                </>
              )}
              <dt className="text-fg-muted">{t('costs.ledger.quota.allowance')}</dt>
              <dd className="min-w-0 text-end text-fg [overflow-wrap:anywhere]">{allowanceText(m, t, f, locale)}</dd>
              {m.included !== null && (
                <>
                  <dt className="text-fg-muted">{t(m.today ? 'costs.ledger.quota.leftToday' : 'costs.ledger.quota.left')}</dt>
                  <dd className="min-w-0 text-end tabular-nums text-fg [overflow-wrap:anywhere]">{amount(m, m.today ? m.today.remaining : (m.remaining ?? 0), t, f, locale)}</dd>
                  <dt className={over ? 'text-danger-fg' : 'text-fg-muted'}>{t(m.period === 'day' ? 'costs.ledger.quota.overDays' : 'costs.ledger.quota.over')}</dt>
                  <dd className={`min-w-0 text-end tabular-nums [overflow-wrap:anywhere] ${m.overage > 0 ? 'text-danger-fg' : 'text-fg'}`} data-testid={`costs-quota-${m.key}-over`}>{amount(m, m.overage, t, f, locale)}</dd>
                </>
              )}
            </dl>
            {m.account && <p className="mt-1 text-xs text-fg-muted">{t('costs.ledger.quota.account')}</p>}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------

function PlansCard({ ledger, t, f, form }: Omit<Common, 'locale'> & { ledger: CostLedger; form: React.ReactNode }) {
  const p = ledger.plans;
  const state = (k: 'workers_paid' | 'r2_paid') => {
    const s = p[k];
    const on = s.on === null ? t('costs.ledger.plans.unknown') : s.on ? t('costs.ledger.plans.on') : t('costs.ledger.plans.off');
    const why =
      s.source === 'admin'
        ? fillNodes(t('costs.ledger.plans.byAdmin'), { name: s.byName ?? t('costs.ledger.plans.anAdmin'), time: s.at ? <LocalTime value={s.at} withTime /> : '' })
        : s.source === 'api'
          ? fillNodes(t('costs.ledger.plans.byApi'), { time: s.at ? <LocalTime value={s.at} withTime /> : '' })
          : t(p.detectedAccess === 'no_billing_read' ? 'costs.ledger.plans.unknownNoBilling' : 'costs.ledger.plans.unknownNever');
    return { on, why };
  };
  return (
    <section id="costs-plans" className="cost-panel min-w-0 scroll-mt-24 p-5 sm:p-6" aria-labelledby="costs-plans-title" data-testid="costs-plans">
      <h2 id="costs-plans-title" className={sectionTitle}>{t('costs.ledger.plans.title')}</h2>
      <p className={sectionNote}>{t('costs.ledger.plans.note', { fee: f.usd(5) })}</p>
      <dl className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(['workers_paid', 'r2_paid'] as const).map((k) => {
          const s = state(k);
          return (
            <div key={k} className="cost-tile min-w-0 p-3" data-testid={`costs-plan-${k}`} data-on={String(p[k].on)} data-source={p[k].source}>
              <dt className="text-sm text-fg-muted">{t(`costs.ledger.plans.keys.${k}`)}</dt>
              <dd className="mt-1 font-semibold text-fg">{s.on}</dd>
              <dd className="mt-1 text-xs text-fg-muted">{s.why}</dd>
            </div>
          );
        })}
      </dl>
      {form ?? <p className="mt-3 text-sm text-fg-muted">{t('costs.ledger.plans.superAdmin')}</p>}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// Related settings for the filter
// ---------------------------------------------------------------------------------------------

export function relatedFor(filter: CostFilter, lines: CostLedgerLine[], access: LedgerAccess, t: Translator): RelatedSetting[] {
  const ids = new Set(lines.map((l) => l.id));
  const out: RelatedSetting[] = [];
  const content = (s: Omit<RelatedSetting, 'allowed'>) => out.push({ ...s, allowed: access.content, why: access.content ? s.why : t('costs.ledger.related.adminOnly') });
  if (ids.has('workers_ai')) {
    content({ id: 'caption-budget', path: '/captions-settings', anchor: 'caption-budget', label: t('costs.ledger.related.captionBudget') });
    content({ id: 'ai-neuron-cap', path: '/moderation/ai/settings', anchor: 'ai-neuron-cap', label: t('costs.ledger.related.moderationCap') });
    content({ id: 'categorize-neuron-cap', path: '/category-suggestions', anchor: 'categorize-neuron-cap', label: t('costs.ledger.related.categorizeCap') });
  }
  if (ids.has('deepl')) content({ id: 'translation-deepl', path: '/captions-settings', anchor: 'translation-deepl', label: t('costs.ledger.related.deeplToggle'), why: t('costs.ledger.related.deeplKeyWhere') });
  if (ids.has('containers')) out.push({ id: 'transcode-troubleshooting', path: '/media/troubleshooting', anchor: 'transcode-troubleshooting', label: t('costs.ledger.related.transcode'), allowed: access.media, why: access.media ? undefined : t('costs.ledger.related.mediaOnly') });
  if (ids.has('plan') || !filter.vendor || filter.vendor === 'cloudflare') out.push({ id: 'costs-plans', path: `/costs${costFilterQuery(filter.vendor, filter.product)}`, anchor: 'costs-plans', label: t('costs.ledger.related.plans'), allowed: true });
  if (ids.has('bunny') || ids.has('resend')) {
    for (const c of ['bunny', 'resend'] as const) if (ids.has(c)) out.push({ id: `connection-${c}`, path: '/costs/settings', anchor: `connection-${c}`, label: t('costs.ledger.related.connection', { credential: t(`costs.ledger.credentials.${c}`) }), allowed: access.manage, why: access.manage ? undefined : t('costs.ledger.access.superAdmin') });
  }
  if (ids.has('fixed')) out.push({ id: 'fixed-costs', path: '/costs/fixed', label: t('costs.ledger.related.fixed'), allowed: true });
  out.push({ id: 'thresholds', path: '/costs/settings', anchor: 'thresholds', label: t('costs.ledger.related.budgetAlert'), allowed: access.manage, why: access.manage ? undefined : t('costs.ledger.access.superAdmin') });
  return out;
}

// ---------------------------------------------------------------------------------------------
// The section
// ---------------------------------------------------------------------------------------------

/** `plansForm`: the super admin's plan form (PlansForm, a client component the page passes in), none for the rest. */
export function LedgerSection({ d, t, f, locale, filter, access, plansForm }: Common & { d: CostsDashboard; filter: CostFilter; access: LedgerAccess; plansForm?: React.ReactNode }) {
  const ledger = d.ledger;
  if (!ledger) return null;
  const lines = ledgerLinesFor(ledger.lines, filter.vendor, filter.product);
  const days = ledger.lines[0]?.days.map((x) => x.day) ?? [];
  const total = sumLedgerLines(lines, days);
  const estimated = lines.filter((l) => l.estimateMtd !== undefined);
  const scope = filter.product ? t(`costs.ledger.lines.${filter.product}`) : filter.vendor ? t(`costs.ledger.vendors.${filter.vendor}`) : t('costs.ledger.filter.allLong');
  const showPlans = !filter.vendor || (filter.vendor === 'cloudflare' && (!filter.product || filter.product === 'plan'));
  return (
    <>
      <section id="costs-ledger" className="cost-panel min-w-0 scroll-mt-24 space-y-5 p-5 sm:p-6" aria-labelledby="costs-ledger-title" data-testid="costs-ledger" data-vendor={filter.vendor ?? 'all'} data-product={filter.product ?? ''}>
        <div>
          <h2 id="costs-ledger-title" className={sectionTitle}>{t('costs.ledger.title', { scope })}</h2>
          <p className={sectionNote}>{t('costs.ledger.note')}</p>
        </div>
        <CostFilterBar filter={filter} t={t} />
        <AccessNotices lines={lines} t={t} f={f} locale={locale} access={access} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Tile label={t('costs.ledger.mtd')} value={f.usd(total.mtd)} badge={<ProvenanceBadge p={total.provenance} t={t} />} testId="costs-ledger-mtd"
            note={estimated.length ? estimated.map((l) => t('costs.ledger.estimateWasLine', { line: lineName(l, t), estimate: f.usd(l.estimateMtd!), actual: f.usd(l.mtd) })).join(t('costs.ledger.listSep')) : undefined} />
          <Tile label={t('costs.ledger.todaySoFar')} value={f.usd(total.today)} badge={<ProvenanceBadge p={total.todayProvenance} t={t} />} testId="costs-ledger-today" />
          <Tile label={t('costs.ledger.projected')} value={f.usd(total.projected)} badge={<ProvenanceBadge p={total.provenance === 'final' ? 'measured' : total.provenance} t={t} />} testId="costs-ledger-projected" note={t('costs.ledger.projectedNote')} />
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold text-fg">{t('costs.ledger.daily.title')}</h3>
          <DailyBars days={total.days} t={t} f={f} />
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted" data-testid="costs-ledger-legend">
            {(['final', 'measured', 'estimate', 'no_access'] as const).map((p) => (
              <span key={p} className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm" style={{ background: PROV_COLOR[p] }} />
                {t(`costs.ledger.prov.${p}`)}
              </span>
            ))}
            <span>{t('costs.ledger.daily.fadedSoFar')}</span>
          </p>
          <DailyTable days={total.days} t={t} f={f} />
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold text-fg">{t('costs.ledger.linesTitle')}</h3>
          <LinesTable lines={lines} t={t} f={f} />
        </div>
        <div>
          <h3 className="mb-1 text-sm font-semibold text-fg">{t('costs.ledger.quota.title')}</h3>
          <p className={`${sectionNote} mb-2`}>{t('costs.ledger.quota.note')}</p>
          <QuotaRows lines={lines} t={t} f={f} locale={locale} />
        </div>
        <RelatedSettings items={relatedFor(filter, lines, access, t)} t={t} testId="costs-related" />
      </section>
      {showPlans && <PlansCard ledger={ledger} t={t} f={f} form={access.manage ? plansForm : null} />}
    </>
  );
}
