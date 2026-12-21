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
  REREAD_CREDENTIALS,
  type CfLedgerProduct,
  type CfMeterKey,
  type CostAccess,
  type CostJobProgress,
  type CostLedger,
  type CostBurst,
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
import { HelpCard } from '@/components/help/HelpCard';
import { linkClass } from '@/components/ui';
import { ChartTips, Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { settingHref } from '@/components/settings/anchor';
import type { SettingId } from '@/lib/settings-relations';
import type { OpsFormats } from '../operations/model';
import { usage } from './details';
import { sectionNote, sectionTitle } from './sections';
import { HelpTip } from '@/components/help/HelpTip';
import { ReadAgain } from './CostJobs';
import { daySpansText, unreadDays } from './jobs-model';
import { CellValue } from '@/components/list/Cell';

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

/** What the signed-in admin may open, for the No access notices' links. */
export interface LedgerAccess {
  /** ops:manage: Connections and plans */
  manage: boolean;
  /** Admin content settings: the DeepL key on Caption settings */
  content: boolean;
}

/** A notice's way to the fix: a link when the admin may open it, else plain text with who can. */
interface FixTarget {
  href: string;
  label: string;
  allowed: boolean;
  why?: string;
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
// The chart palette's tested colour-blind-safe hues (aun-charts.css), not the theme's status colours: in
// Fawanees the link/info colour is gold like the warning, so Measured and Estimate read the same
const PROV_COLOR: Record<CostProvenance, string> = { final: 'var(--fanous-chart-fixed)', measured: 'var(--fanous-chart-containers)', estimate: 'var(--fanous-chart-plan)', no_access: 'var(--fanous-chart-ai)' };
/** Credentials with a card under Connections; the rest (DeepL) live elsewhere. */
const CONNECTION_CREDENTIALS = new Set(['cloudflare', 'cloudflare_old', 'bunny', 'resend']);
const th = 'px-3 py-2 font-medium whitespace-nowrap';
const td = 'px-3 py-2 align-top';

export function ProvenanceBadge({ p, t, testId }: { p: CostProvenance; t: Translator; testId?: string }) {
  return (
    <Tip help="costs.provenance" className="cost-pill whitespace-nowrap" data-tone={PROV_TONE[p]} data-provenance={p} data-testid={testId}>
      {t(`costs.ledger.prov.${p}`)}
    </Tip>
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
      data-help-exempt="a filter link: its text says what it shows"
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

/** The notice's days as the badge says them: each run of consecutive days a span (daySpansText), with the count. */
function dayRange(days: string[], f: OpsFormats, t: Translator, locale: string): string {
  if (!days.length) return '';
  if (days.length === 1) return f.day(days[0]!);
  return t('costs.ledger.access.range', { spans: daySpansText(days, f, locale, t('costs.ledger.listSep')), count: counted(days.length, 'day', 'costs.ledger.units.days', t, f, locale) });
}

const canReread = (credential: CostAccess['credential']) => credential !== null && (REREAD_CREDENTIALS as readonly string[]).includes(credential);

/**
 * One notice per credential and reason over the shown lines: "No access: <token>, <permission missing>". Once the
 * credential is set (or passes a test) after the days were tried, the notice says the days are being read again
 * instead of "none is set", and goes away when they are read. The Cloudflare tokens' notices carry Read again now
 * (super admins) and the progress of the runs reading them.
 */
export function AccessNotices({ lines, t, f, locale, access, jobs = [] }: Common & { lines: CostLedgerLine[]; access: LedgerAccess; jobs?: readonly CostJobProgress[] }) {
  const groups = new Map<string, CostAccess & { lines: string[] }>();
  for (const l of lines) {
    for (const a of l.access) {
      const key = `${a.credential}|${a.reason}|${a.permission}|${a.readingAgainSince ?? ''}`;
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
        const reading = g.readingAgainSince ?? null;
        const days = dayRange(g.days, f, t, locale);
        const tried = g.at && <> {fillNodes(t('costs.ledger.access.at'), { time: <LocalTime value={g.at} withTime /> })}</>;
        const reread = canReread(g.credential) && g.days.length > 0 && <ReadAgain credential={g.credential!} initial={jobs} canManage={access.manage} testId={`costs-access-${g.credential}-reread`} />;
        if (reading) {
          // Set since the days were tried: nothing to fix, they are being read again (a queued run, else the hourly pass)
          return (
            <li key={`${g.credential}-${g.reason}-${g.permission}-reading`} role="status" className="cost-tile px-3 py-2 text-sm text-fg" data-testid={`costs-access-${g.credential ?? 'unknown'}`} data-reason={g.reason} data-reading="true">
              <p className="font-medium">{fillNodes(t('costs.ledger.access.readingTitle'), { credential, time: <LocalTime value={reading} withTime /> })}</p>
              <p className="mt-0.5">
                {fillNodes(t('costs.ledger.access.readingWhat'), { lines: g.lines.join(t('costs.ledger.listSep')), days })}
                {tried}
              </p>
              {reread}
            </li>
          );
        }
        // The exact credential card (?focus= survives the sign-in redirect), or the DeepL key on Caption settings
        const target: FixTarget | null = linkable
          ? { href: settingHref({ route: '/costs/connections', anchor: `connection-${g.credential}` }), label: g.reason === 'missing_permission' && permission ? t('costs.ledger.access.fixPermission', { credential, permission }) : t('costs.ledger.access.fix', { credential }), allowed: access.manage, why: access.manage ? undefined : t('costs.ledger.access.superAdmin') }
          : g.credential === 'deepl'
            ? { href: settingHref('caption-deepl'), label: t('costs.ledger.access.deeplKey'), allowed: access.content, why: access.content ? undefined : t('costs.ledger.access.adminOnly') }
            : null;
        return (
          <li key={`${g.credential}-${g.reason}-${g.permission}`} role="alert" className="rounded border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg" data-testid={`costs-access-${g.credential ?? 'unknown'}`} data-reason={g.reason}>
            <p className="font-medium">
              {/* A missing permission names it on its token: "No access: Billing Read missing on the Cloudflare token" */}
              {g.reason === 'missing_permission' && permission
                ? fillNodes(t('costs.ledger.access.titlePermission'), { credential, permission })
                : fillNodes(t('costs.ledger.access.title'), { credential, reason })}
            </p>
            <p className="mt-0.5 text-fg">
              {fillNodes(t(g.days.length ? 'costs.ledger.access.what' : 'costs.ledger.access.whatNoDays'), { lines: g.lines.join(t('costs.ledger.listSep')), days })}
              {g.accountId && <> {fillNodes(t('costs.ledger.access.account'), { id: <span dir="ltr" className="whitespace-nowrap font-mono text-xs">{g.accountId.length > 14 ? `${g.accountId.slice(0, 8)}…${g.accountId.slice(-6)}` : g.accountId}</span> })}</>}
              {tried}
            </p>
            {target && (
              <p className="mt-1">
                {target.allowed ? (
                  <Link href={target.href} className="font-medium text-accent underline underline-offset-2" data-testid={`costs-access-${g.credential}-link`}>{target.label}</Link>
                ) : (
                  <span className="text-fg" data-testid={`costs-access-${g.credential}-text`}>{target.label}</span>
                )}
                {target.why && <span className="text-fg-muted"> · {target.why}</span>}
              </p>
            )}
            {reread}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A figure some of whose days were not read: "4 days not read (Dec 1 – 4)" with the "?" that says what it means,
 * instead of "No access" over figures that are there. A figure with no day read at all keeps "No access".
 */
function provenanceOrUnread(l: CostLedgerLine, p: CostProvenance, t: Translator, f: OpsFormats, locale: string, testId?: string) {
  return unreadBadge(l.days, p, t, f, locale, lineName(l, t), testId);
}

/** The same over any days (a line's, or the totals' across the shown lines). */
function unreadBadge(days: readonly { day: string; provenance: string }[], p: CostProvenance, t: Translator, f: OpsFormats, locale: string, context: string, testId?: string) {
  const unread = p === 'no_access' ? unreadDays(days) : [];
  if (!unread.length || unread.length === days.length) return { badge: <ProvenanceBadge p={p} t={t} testId={testId} />, unread: [] as string[], range: '' };
  // Each run of consecutive days on its own (Dec 1 – 2, Dec 4), never one span over a day that was read
  const range = daySpansText(unread, f, locale, t('costs.ledger.listSep'));
  return {
    badge: (
      <span className="inline-flex max-w-full items-center gap-1">
        <Tip help="costs.unread-days" className="cost-pill cost-pill-wrap" data-tone="warn" data-provenance="no_access" data-not-read={unread.length} data-testid={testId}>
          {t('costs.ledger.notRead', { count: unread.length, range })}
        </Tip>
        <HelpTip id="costs.collection.daysNotRead" className="shrink-0" context={context} />
      </span>
    ),
    unread,
    range,
  };
}

/** Why a figure's days were not read and, for the Cloudflare tokens, Read again now with its progress. */
function UnreadDetails({ l, t, access, jobs, testId }: { l: CostLedgerLine; t: Translator; access: LedgerAccess; jobs: readonly CostJobProgress[]; testId: string }) {
  if (!l.access.length) return null;
  return (
    <details className="mt-2 text-xs" data-testid={testId}>
      <summary className="cursor-pointer text-fg-muted">{t('costs.ledger.notReadDetails')}</summary>
      <ul className="mt-1 space-y-1">
        {l.access.map((a) => {
          const credential = a.credential ? t(`costs.ledger.credentials.${a.credential}`) : t('costs.ledger.credentials.unknown');
          return (
            <li key={`${a.credential}-${a.reason}-${a.permission}`} className="text-fg">
              {a.readingAgainSince
                ? fillNodes(t('costs.ledger.notReadReading'), { credential, time: <LocalTime value={a.readingAgainSince} withTime /> })
                : fillNodes(t('costs.ledger.notReadWhy'), { credential, reason: t(`costs.ledger.reasons.${a.reason}`, { permission: a.permission ? CF_PERMISSIONS[a.permission] : '' }) })}
              {canReread(a.credential) && <ReadAgain credential={a.credential!} initial={jobs} canManage={access.manage} testId={`${testId}-${a.credential}`} />}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

// ---------------------------------------------------------------------------------------------
// Totals, days, lines, meters
// ---------------------------------------------------------------------------------------------

function Tile({ help, label, value, note, badge, testId }: { help: HelpId; label: string; value: string; note?: React.ReactNode; badge: React.ReactNode; testId: string }) {
  return (
    <HelpCard as="div" help={help} className="cost-tile min-w-0 p-4" data-testid={testId}>
      {/* The label, then the badge on a row of its own: the same place on every tile */}
      <p className="text-sm text-fg-muted">{label}</p>
      <div className="mt-1 min-w-0" data-testid={`${testId}-badge`}>{badge}</div>
      <p className="mt-1 text-2xl font-bold tabular-nums text-fg [overflow-wrap:anywhere]" data-testid={`${testId}-value`}>{value.replace(/ /g, ' ')}</p>
      {note && <p className="mt-1 text-xs text-fg-muted">{note}</p>}
    </HelpCard>
  );
}

function DailyBars({ days, t, f }: Omit<Common, 'locale'> & { days: ReturnType<typeof sumLedgerLines>['days'] }) {
  const max = Math.max(0, ...days.map((d) => d.usd));
  return (
    <ChartTips help="costs.ledger-daily" className="flex h-28 items-end gap-0.5 sm:gap-1" role="group" aria-label={t('costs.ledger.daily.chartLabel', { count: days.length })} testId="costs-ledger-bars">
      {days.map((d, i) => {
        const h = max > 0 && d.usd > 0 ? Math.max(6, (d.usd / max) * 100) : 3;
        const color = PROV_COLOR[d.provenance];
        const lines = [`${f.day(d.day)}: ${f.usd(d.usd)}`, t(`costs.ledger.prov.${d.provenance}`), ...(d.complete ? [] : [t('costs.ledger.daily.soFar')])];
        return (
          <span
            key={d.day}
            role="img"
            aria-label={lines.join(t('common.sep'))}
            data-tip={lines.join('\n')}
            tabIndex={i === days.length - 1 ? 0 : -1}
            className="min-w-0 flex-1 rounded-t-sm"
            style={{ height: `${h}%`, background: color, opacity: d.complete ? 1 : 0.55 }}
            data-day={d.day}
          />
        );
      })}
    </ChartTips>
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

function LinesTable({ lines, t, f, locale }: Common & { lines: CostLedgerLine[] }) {
  const badge = (l: CostLedgerLine, testId?: string) => provenanceOrUnread(l, l.provenance, t, f, locale, testId).badge;
  const estimateNote = (l: CostLedgerLine) => (
    <>
      {l.estimateMtd !== undefined && <span className="block text-xs text-fg-muted" data-testid={`costs-line-${l.id}-estimate`}>{t('costs.ledger.estimateWas', { estimate: f.usd(l.estimateMtd), actual: f.usd(l.mtd) })}</span>}
      {l.perUse && <PerUseNote id={l.id} u={l.perUse} t={t} f={f} locale={locale} />}
    </>
  );
  return (
    <>
      {/* Phone: one card per line, nothing scrolls sideways */}
      <ul className="space-y-2 sm:hidden" data-testid="costs-lines-list">
        {lines.map((l) => (
          <li key={l.id} className="cost-tile min-w-0 p-3" data-testid={`costs-line-${l.id}`}>
            {/* The badge on its own row under the name, the same on every card */}
            <p className="font-medium text-fg">{lineName(l, t)}</p>
            <div className="mt-1">{badge(l)}</div>
            {/* One row per figure: three columns split «دولار أمريكي» mid-word at 390px */}
            <dl className="mt-2 space-y-1 text-sm">
              {([['costs.ledger.mtd', l.mtd], ['costs.ledger.today', l.today], ['costs.ledger.projected', l.projected]] as const).map(([k, v]) => (
                <div key={k} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
                  <dt className="text-xs text-fg-muted">{t(k)}</dt>
                  <dd className="tabular-nums text-fg">{f.usd(v)}</dd>
                </div>
              ))}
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
                <td className={`${td} text-end tabular-nums text-fg`}><CellValue value={f.usd(l.mtd)} /></td>
                <td className={`${td} text-end tabular-nums text-fg`}><CellValue value={f.usd(l.today)} /></td>
                <td className={`${td} text-end tabular-nums text-fg`}><CellValue value={f.usd(l.projected)} /></td>
                <td className={td}>
                  <span className="flex flex-wrap gap-1">
                    {badge(l, `costs-line-${l.id}-provenance`)}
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

function QuotaRows({ lines, t, f, locale, access, jobs }: Common & { lines: CostLedgerLine[]; access: LedgerAccess; jobs: readonly CostJobProgress[] }) {
  const rows = lines.flatMap((l) => l.meters.map((m) => ({ l, m })));
  if (!rows.length) return <p className={sectionNote}>{t('costs.ledger.quota.empty')}</p>;
  // Meters with no usage this month fold away (a dozen empty cards made the section a page long)
  const used = rows.filter(({ m }) => m.used > 0 || m.overage > 0 || (m.today?.used ?? 0) > 0);
  const idle = rows.filter((r) => !used.includes(r));
  return (
    <>
      {used.length ? <QuotaList rows={used} t={t} f={f} locale={locale} access={access} jobs={jobs} testId="costs-quotas" /> : <p className={sectionNote}>{t('costs.ledger.quota.noneUsed')}</p>}
      {idle.length > 0 && (
        <details className="mt-2" data-testid="costs-quotas-idle">
          <summary className="cursor-pointer text-sm text-fg-muted">{t('costs.ledger.quota.idle', { count: f.count(idle.length) })}</summary>
          <div className="mt-2"><QuotaList rows={idle} t={t} f={f} locale={locale} access={access} jobs={jobs} testId="costs-quotas-idle-list" /></div>
        </details>
      )}
    </>
  );
}

function QuotaList({ rows, t, f, locale, testId, access, jobs }: Common & { rows: { l: CostLedgerLine; m: CostMeterQuota }[]; testId: string; access: LedgerAccess; jobs: readonly CostJobProgress[] }) {
  return (
    <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2" data-testid={testId}>
      {rows.map(({ l, m }) => {
        const over = m.today ? m.today.overage > 0 : m.overage > 0;
        const share = m.included ? Math.min(1, (m.today ? m.today.used : m.used) / m.included) : null;
        const prov = provenanceOrUnread(l, m.provenance, t, f, locale, `costs-quota-${m.key}-provenance`);
        return (
          <li key={`${l.id}-${m.key}`} className="cost-tile min-w-0 p-3" data-testid={`costs-quota-${m.key}`} data-period={m.period}>
            {/* The name, then the badge on a row of its own: the same place on every card, whatever the name's length (owner 2026-12-09) */}
            <p className="min-w-0 font-medium text-fg [overflow-wrap:anywhere]"><bdi>{meterName(m, t)}</bdi></p>
            <div className="mt-1 min-w-0" data-testid={`costs-quota-${m.key}-badge`}>{prov.badge}</div>
            {share !== null && (
              <Tip
                as="div"
                help="costs.quota-bar"
                icon
                detail={`${amount(m, m.today ? m.today.used : m.used, t, f, locale)} / ${allowanceText(m, t, f, locale)}`}
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2"
              >
                <span aria-hidden="true" className="block h-full rounded-full" style={{ width: `${Math.max(2, share * 100)}%`, background: over ? 'var(--danger-fg)' : share >= 0.8 ? 'var(--warning-fg)' : 'var(--accent)' }} />
              </Tip>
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
            {/* Partial, not final: the figures above leave out the days not read */}
            {prov.unread.length > 0 && <p className="mt-1 text-xs text-warning-fg" data-testid={`costs-quota-${m.key}-partial`}>{t('costs.ledger.quota.partial', { range: prov.range })}</p>}
            {m.account && <p className="mt-1 text-xs text-fg-muted">{t('costs.ledger.quota.account')}</p>}
            {prov.unread.length > 0 && <UnreadDetails l={l} t={t} access={access} jobs={jobs} testId={`costs-quota-${m.key}-why`} />}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------

function PlansCard({ ledger, t, f, manage }: Omit<Common, 'locale'> & { ledger: CostLedger; manage: boolean }) {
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
    <HelpCard help="costs.plans" id="costs-plans" className="cost-panel min-w-0 scroll-mt-24 p-5 sm:p-6" aria-labelledby="costs-plans-title" data-testid="costs-plans">
      <h2 id="costs-plans-title" className={sectionTitle}>{t('costs.ledger.plans.title')}</h2>
      <p className={sectionNote}>{t('costs.ledger.plans.note', { fee: f.usd(5) })}</p>
      <dl className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(['workers_paid', 'r2_paid'] as const).map((k) => {
          const s = state(k);
          return (
            <HelpCard as="div" dl help="costs.plan-state" key={k} className="cost-tile min-w-0 p-3" data-testid={`costs-plan-${k}`} data-on={String(p[k].on)} data-source={p[k].source}>
              <dt className="text-sm text-fg-muted">{t(`costs.ledger.plans.keys.${k}`)}</dt>
              <dd className="mt-1 font-semibold text-fg">{s.on}</dd>
              <dd className="mt-1 text-xs text-fg-muted">{s.why}</dd>
            </HelpCard>
          );
        })}
      </dl>
      <p className="mt-3 text-sm text-fg-muted">
        {manage ? <a href="/costs/rates#costs-plans-setting" className={linkClass} data-testid="costs-plans-change">{t('costs.ledger.plans.change')}</a> : t('costs.ledger.plans.superAdmin')}
      </p>
    </HelpCard>
  );
}

/** The transcoder's cost per upload and per media hour this month (Containers billed over media_jobs ready). */
function PerUseNote({ id, u, t, f, locale }: Common & { id: string; u: NonNullable<CostLedgerLine['perUse']> }) {
  return (
    <span className="block text-xs text-fg-muted" data-testid={`costs-line-${id}-per-use`}>
      {u.perUpload === null || u.perMediaHour === null
        ? t('costs.ledger.perUseNone')
        : t('costs.ledger.perUse', {
            perUpload: f.usd(u.perUpload),
            perHour: f.usd(u.perMediaHour),
            uploads: formatCount(u.uploads, 'video', locale as Locale, { compact: true }),
            hours: formatCount(Math.round(u.mediaHours), 'hour', locale as Locale, { compact: true }),
          })}
    </span>
  );
}

/** The one-time bursts of the shown lines the projection leaves out, each with its reason (videos bulk imported that day). */
function BurstNotes({ bursts, lines, t, f, locale }: Common & { bursts: CostBurst[]; lines: CostLedgerLine[] }) {
  const shown = new Set(lines.map((l) => l.id));
  const kept = bursts.map((b) => ({ ...b, lines: b.lines.filter((id) => shown.has(id)) })).filter((b) => b.lines.length);
  if (!kept.length) return null;
  return (
    <>
      {kept.map((b) => (
        <span key={b.day} className="mt-1 block" data-testid={`costs-burst-${b.day}`} data-imports={b.imports}>
          {t('costs.ledger.burst', {
            day: f.day(b.day),
            usd: f.usd(b.usd),
            lines: b.lines.map((id) => lineName({ id }, t)).join(t('costs.ledger.listSep')),
            times: f.count(b.usualUsd > 0 ? Math.round(b.usd / b.usualUsd) : 0),
          })}
          {b.imports > 0 && <> {t('costs.ledger.burstImports', { count: formatCount(b.imports, 'video', locale as Locale, { compact: true }) })}</>}
        </span>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Related settings for the filter (the shared registry: lib/settings-relations.ts)
// ---------------------------------------------------------------------------------------------

const PRODUCT_SETTING: Partial<Record<CfLedgerProduct, SettingId>> = { workers_ai: 'costs-workers-ai', containers: 'costs-containers', r2: 'costs-r2' };
const VENDOR_SETTING: Partial<Record<CostVendor, SettingId>> = { bunny: 'costs-bunny', deepl: 'costs-deepl', resend: 'costs-resend', fixed: 'costs-fixed' };

/** The registered setting whose related settings the filtered ledger shows: the product's, the vendor's, else the budget's alert thresholds. */
export function relatedSettingFor(filter: CostFilter): SettingId {
  if (filter.product) return PRODUCT_SETTING[filter.product] ?? 'costs-thresholds';
  if (filter.vendor) return VENDOR_SETTING[filter.vendor] ?? 'costs-thresholds';
  return 'costs-thresholds';
}

// ---------------------------------------------------------------------------------------------
// The section
// ---------------------------------------------------------------------------------------------

/**
 * `related`: the shared RelatedSettings for relatedSettingFor(filter) (a client component the page passes in).
 */
export function LedgerSection({ d, t, f, locale, filter, access, related }: Common & { d: CostsDashboard; filter: CostFilter; access: LedgerAccess; related?: React.ReactNode }) {
  const ledger = d.ledger;
  if (!ledger) return null;
  const lines = ledgerLinesFor(ledger.lines, filter.vendor, filter.product);
  const days = ledger.lines[0]?.days.map((x) => x.day) ?? [];
  const total = sumLedgerLines(lines, days);
  const estimated = lines.filter((l) => l.estimateMtd !== undefined);
  // A day is not read when any shown line could not read it: the totals say which, not "No access" over figures that are there
  const unreadSet = new Set(lines.flatMap((l) => unreadDays(l.days)));
  const totalDays = days.map((day) => ({ day, provenance: unreadSet.has(day) ? 'no_access' : 'read' }));
  const totalBadge = (p: CostProvenance, testId: string) => unreadBadge(totalDays, p, t, f, locale, scope, testId).badge;
  const scope = filter.product ? t(`costs.ledger.lines.${filter.product}`) : filter.vendor ? t(`costs.ledger.vendors.${filter.vendor}`) : t('costs.ledger.filter.allLong');
  const showPlans = !filter.vendor || (filter.vendor === 'cloudflare' && (!filter.product || filter.product === 'plan'));
  return (
    <>
      <HelpCard help="costs.ledger" id="costs-ledger" className="cost-panel min-w-0 scroll-mt-24 space-y-5 p-5 sm:p-6" aria-labelledby="costs-ledger-title" data-testid="costs-ledger" data-vendor={filter.vendor ?? 'all'} data-product={filter.product ?? ''}>
        <div>
          <h2 id="costs-ledger-title" className={sectionTitle}>{t('costs.ledger.title', { scope })}</h2>
          <p className={sectionNote}>{t('costs.ledger.note')}</p>
        </div>
        <CostFilterBar filter={filter} t={t} />
        <AccessNotices lines={lines} t={t} f={f} locale={locale} access={access} jobs={d.jobs ?? []} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Tile help="costs.ledger-mtd" label={t('costs.ledger.mtd')} value={f.usd(total.mtd)} badge={totalBadge(total.provenance, 'costs-ledger-mtd-provenance')} testId="costs-ledger-mtd"
            note={estimated.length ? estimated.map((l) => t('costs.ledger.estimateWasLine', { line: lineName(l, t), estimate: f.usd(l.estimateMtd!), actual: f.usd(l.mtd) })).join(t('costs.ledger.listSep')) : undefined} />
          <Tile help="costs.ledger-today" label={t('costs.ledger.todaySoFar')} value={f.usd(total.today)} badge={<ProvenanceBadge p={total.todayProvenance} t={t} />} testId="costs-ledger-today" />
          <Tile help="costs.ledger-projected" label={t('costs.ledger.projected')} value={f.usd(total.projected)} badge={totalBadge(total.provenance === 'final' ? 'measured' : total.provenance, 'costs-ledger-projected-provenance')} testId="costs-ledger-projected" note={<>{t('costs.ledger.projectedNote')}<BurstNotes bursts={ledger.bursts ?? []} lines={lines} t={t} f={f} locale={locale} /></>} />
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold text-fg">{t('costs.ledger.daily.title')}</h3>
          <DailyBars days={total.days} t={t} f={f} />
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted" data-testid="costs-ledger-legend">
            {(['final', 'measured', 'estimate', 'no_access'] as const).map((p) => (
              <Tip key={p} help="costs.provenance" className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm" style={{ background: PROV_COLOR[p] }} />
                {t(`costs.ledger.prov.${p}`)}
              </Tip>
            ))}
            <span>{t('costs.ledger.daily.fadedSoFar')}</span>
          </p>
          <DailyTable days={total.days} t={t} f={f} />
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold text-fg">{t('costs.ledger.linesTitle')}</h3>
          <LinesTable lines={lines} t={t} f={f} locale={locale} />
        </div>
        <div>
          <h3 className="mb-1 text-sm font-semibold text-fg">{t('costs.ledger.quota.title')}</h3>
          <p className={`${sectionNote} mb-2`}>{t('costs.ledger.quota.note')}</p>
          <QuotaRows lines={lines} t={t} f={f} locale={locale} access={access} jobs={d.jobs ?? []} />
        </div>
        {related}
      </HelpCard>
      {showPlans && <PlansCard ledger={ledger} t={t} f={f} manage={access.manage} />}
    </>
  );
}
