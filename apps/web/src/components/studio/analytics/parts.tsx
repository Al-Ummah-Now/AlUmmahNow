'use client';

import { useId } from 'react';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import { useLanguage } from '@/hooks/useLanguage';
import { dateTimeFormat, numberFormat, fillTemplate } from '@al-ummah/shared-types';
import { OTHER_ORIGIN, RANGE_PRESETS, originRows, trafficRows, type RangePreset, type TrafficData } from '@/lib/studio/analytics';

/** The dates an analytics page covers. */
export function RangeSelect({ value, onChange, locale }: { value: RangePreset; onChange: (value: RangePreset) => void; locale: string }) {
  const { t } = useLanguage();
  const text = t.studio.analytics;
  const id = useId();
  return (
    <span className="[&_.tsf-trigger]:!h-11">
      <span id={`${id}-label`} className="sr-only">{text.rangeLabel}</span>
      <ThemedSelectField id={id} aria-labelledby={`${id}-label ${id}`} value={value} onChange={(event) => onChange(event.target.value as RangePreset)} data-testid="studio-analytics-range">
        {RANGE_PRESETS.map((preset) => <option key={preset} value={preset}>{fillTemplate(locale, text.ranges[preset], { days: Number(preset) })}</option>)}
      </ThemedSelectField>
    </span>
  );
}

export function StatCard({ label, value, change, note, locale }: { label: string; value: string; change?: number | null; note?: string; locale?: string }) {
  const { t, lang } = useLanguage();
  // A change in percent (12 = 12%): «+١٢٪» / "+12%"
  const signed = numberFormat(locale ?? lang ?? 'en', { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 0 });
  return (
    <div className="rounded-md border border-border bg-card p-3" data-testid="studio-stat">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums text-foreground">{value}</div>
      {change !== undefined && change !== null && (
        <div className="text-xs text-muted-foreground">
          {t.studio.analytics.change.replace('{change}', signed.format(change / 100))}
        </div>
      )}
      {note && <div className="text-xs text-muted-foreground">{note}</div>}
    </div>
  );
}

/** A row's share of the views as a percent; a row with views never reads as 0%. */
function shareFormat(locale: string, lessThanOnePercent: string): (value: number, views: number) => string {
  const percent = numberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });
  return (value, views) => (views > 0 && value < 0.005 ? fillTemplate(locale, lessThanOnePercent, { percent: percent.format(0.01) }) : percent.format(value));
}

/** Sources ranked by views. Bars are the one colour; each row carries its own label and numbers. */
export function TrafficSources({ traffic, locale }: { traffic: TrafficData; locale: string }) {
  const { t } = useLanguage();
  const text = t.studio.analytics;
  const rows = trafficRows(traffic);
  const number = numberFormat(locale);
  const share = shareFormat(locale, text.lessThanOnePercent);

  return (
    <section aria-labelledby="studio-traffic" data-testid="studio-traffic">
      <h2 id="studio-traffic" className="mb-1 text-base font-semibold text-foreground">{text.traffic.title}</h2>
      <p className="mb-3 text-xs text-muted-foreground">{text.traffic.note}</p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{text.empty}</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li key={row.source} className="text-sm" data-testid={`studio-traffic-${row.source}`}>
              <div className="flex justify-between gap-2">
                <span className="text-foreground">{text.traffic.sources[row.source as keyof typeof text.traffic.sources] ?? row.source}</span>
                <span className="tabular-nums text-muted-foreground">{number.format(row.views)} ({share(row.share, row.views)})</span>
              </div>
              <div className="mt-1 h-1.5 rounded bg-muted-foreground/30">
                <div className="h-1.5 rounded bg-primary" style={{ inlineSize: `${Math.max(1, row.share * 100)}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {traffic.externalHosts.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-1 text-sm font-medium text-foreground">{text.traffic.externalTitle}</h3>
          <ul className="text-sm">
            {traffic.externalHosts.map((host) => (
              <li key={host.host} className="flex justify-between gap-2 border-t border-border py-1">
                <span dir="ltr" className="truncate text-foreground">{host.host}</span>
                <span className="tabular-nums text-muted-foreground">{number.format(host.views)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** A country code in the page language ("EG" → "Egypt" / «مصر»); unknown codes as they are. */
function countryName(code: string, locale: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Where viewers watch (request origin): app or site, device, country (top 10 + other), interface
 * language and campaign links; `shared` for a video shared by another channel, whose campaigns stay out. Shown only once something was collected, each list only when it has rows.
 */
export function ViewerOrigins({ traffic, locale, shared = false }: { traffic: TrafficData; locale: string; shared?: boolean }) {
  const { t } = useLanguage();
  const text = t.studio.analytics.origin;
  const number = numberFormat(locale);
  const share = shareFormat(locale, t.studio.analytics.lessThanOnePercent);
  const total = traffic.totalViews;
  const named = (map: Record<string, string>, key: string) => (key === OTHER_ORIGIN ? text.other : map[key] ?? key);
  const lists = [
    { id: 'surfaces', title: text.surfacesTitle, rows: originRows(traffic.surfaces, total), label: (k: string) => named(text.surfaces, k), ltr: false },
    { id: 'devices', title: text.devicesTitle, rows: originRows(traffic.devices, total), label: (k: string) => named(text.devices, k), ltr: false },
    { id: 'countries', title: text.countriesTitle, rows: originRows(traffic.countries, total, 10), label: (k: string) => (k === OTHER_ORIGIN ? text.otherCountries : countryName(k, locale)), ltr: false },
    { id: 'languages', title: text.languagesTitle, rows: originRows(traffic.languages, total), label: (k: string) => named(text.languages, k), ltr: false },
    { id: 'campaigns', title: text.campaignsTitle, rows: originRows(traffic.campaigns, total), label: (k: string) => (k === OTHER_ORIGIN ? text.other : k), ltr: true },
    // A list that only says Other tells the creator nothing
  ].filter((l) => l.rows.some((row) => row.key !== OTHER_ORIGIN));
  if (lists.length === 0) return null;

  return (
    <section aria-labelledby="studio-origin" data-testid="studio-origin">
      <h2 id="studio-origin" className="mb-1 text-base font-semibold text-foreground">{text.title}</h2>
      <p className="mb-3 text-xs text-muted-foreground">{shared ? text.sharedNote : text.note}</p>
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        {lists.map((list) => (
          <div key={list.id} data-testid={`studio-origin-${list.id}`}>
            <h3 className="mb-2 text-sm font-medium text-foreground">{list.title}</h3>
            <ul className="space-y-2">
              {list.rows.map((row) => (
                <li key={row.key} className="text-sm" data-testid={`studio-origin-${list.id}-${row.key}`}>
                  <div className="flex justify-between gap-2">
                    <span className="truncate text-foreground" dir={list.ltr && row.key !== OTHER_ORIGIN ? 'ltr' : undefined}>{list.label(row.key)}</span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{number.format(row.views)} ({share(row.share, row.views)})</span>
                  </div>
                  <div className="mt-1 h-1.5 rounded bg-muted-foreground/30">
                    <div className="h-1.5 rounded bg-primary" style={{ inlineSize: `${Math.max(1, row.share * 100)}%` }} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * "Views and watch time updated <time>" when the totals come from the hourly analytics rebuild
 * (wiki AUN-ANALYTICS-LAKE L3). Nothing while they are the live counters.
 */
export function TotalsUpdated({ at, locale }: { at?: string | null; locale: string }) {
  const { t } = useLanguage();
  const date = at ? new Date(at) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  const time = dateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
  return (
    <p className="-mt-2 mb-4 text-xs text-muted-foreground" data-testid="studio-analytics-updated">
      <time dateTime={date.toISOString()}>{fillTemplate(locale, t.studio.analytics.totalsUpdated, { time })}</time>
    </p>
  );
}
