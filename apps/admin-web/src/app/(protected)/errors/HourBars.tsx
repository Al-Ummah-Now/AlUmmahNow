'use client';

/**
 * The bars of the error timeline (HourlyChart), each a chart mark: hovering, focusing or tapping one
 * shows its hour, in the admin's zone like the axis, and its count (owner rule 2026-12-09: every chart
 * has tooltips). The arrow keys move between the hours. Client-side because the hour is the viewer's.
 */
import { ChartTips } from '@/components/help/Tip';
import { useTimeZone } from '@/components/LocalTime';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, hourDate } from '@/i18n/translate';

export function HourBars({ hours, top, label }: { hours: { hour: string; occurrences: number }[]; top: number; label: string }) {
  const { t, locale } = useLanguage();
  const zone = useTimeZone();
  const last = hours.length - 1;
  return (
    <ChartTips help="errors.timeline" role="group" aria-label={label} className="absolute inset-0 flex items-end gap-px" testId="error-hourly-bars">
      {hours.map((h, i) => {
        const tip = t('errorsPage.timelineHour', { hour: formatDate(hourDate(h.hour), locale, true, zone, { whole: true }), count: h.occurrences });
        return (
          <div key={h.hour} className="group relative flex h-full flex-1 items-end" data-tip={tip} role="img" aria-label={tip} tabIndex={i === last ? 0 : -1} data-testid="error-hourly-bar">
            <div className="w-full rounded-t-sm bg-chart-1 group-hover:opacity-80" style={{ height: h.occurrences ? `max(2px, ${(h.occurrences / top) * 100}%)` : 0 }} />
          </div>
        );
      })}
    </ChartTips>
  );
}
