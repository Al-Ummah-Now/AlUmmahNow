'use client';

/**
 * The secondary Hijri date beside a full date (wiki E21 §4 21.2, E21-D2): "12 December 2026 ·
 * 3 Rajab 1448 AH". Only with the viewer's Hijri switch on; the Gregorian date stays the stored
 * value. The day comes from the provider's month (never computed here), moved by the viewer's shift.
 */
import { formatHijriDate } from '@al-ummah/shared-types';
import { MetaSep } from '@/components/ui/MetaSep';
import { dayKey } from '@/lib/islamic/prayer-api';
import { detectBrowserTimeZone } from '@/lib/notifications/prayer-quiet-windows';
import { useHijriFor, useIslamic } from '@/lib/islamic/useIslamic';

export function HijriSecondaryDate({ value, lang }: { value: string | Date | null | undefined; lang: string }) {
  const islamic = useIslamic();
  const at = value ? new Date(value).getTime() : Number.NaN;
  // The day in the viewer's city, else in this browser's zone
  const zone = islamic.city?.timeZone ?? detectBrowserTimeZone() ?? 'UTC';
  const key = Number.isFinite(at) && islamic.hijri ? dayKey(at, zone) : null;
  const hijri = useHijriFor(islamic.hijri, key, islamic.prefs.hijriShiftDays);
  if (!hijri) return null;
  return (
    <>
      {/* The line may wrap at the separator, never inside the Hijri date */}
      <MetaSep lang={lang} en="·" spaced />
      <span className="whitespace-nowrap" data-testid="hijri-date">{formatHijriDate(lang, hijri)}</span>
    </>
  );
}
