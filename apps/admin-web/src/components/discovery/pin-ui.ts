'use client';

/**
 * Small pieces the Pins section, the pin form and the "Pin…" dialog share: the names of places,
 * error messages, item names and the local ↔ instant time helpers.
 */
import { DISCOVERY_MAX_PIN_POSITION, type DiscoveryAdminState } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import type { DiscoveryResult } from '@/lib/api/discovery';
import type { PinPlace } from './pin-model';

export const clampPosition = (value: string) => Math.max(1, Math.min(DISCOVERY_MAX_PIN_POSITION, Math.trunc(Number(value)) || 1));

export const smallButton =
  'inline-flex items-center justify-center min-h-11 min-w-11 px-3 rounded border border-border bg-surface-2 hover:bg-surface-hover text-fg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:cursor-not-allowed';
export const chip = 'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium';

const KNOWN_ERRORS = ['forbidden', 'invalid_target', 'target_not_found', 'already_pinned', 'invalid_position', 'invalid_window', 'invalid_note', 'not_published', 'invalid_priority'];

type Fail = Extract<DiscoveryResult<unknown>, { ok: false }>;

export function useFail() {
  const { t } = useLanguage();
  return (r: Fail) => t((r.code && KNOWN_ERRORS.includes(r.code) ? `discovery.errors.${r.code}` : 'discovery.errors.failed') as MessageKey);
}

export function useItemName() {
  const { t, locale } = useLanguage();
  return (item: { title: string | null; titleLocalized?: { en?: string; ar?: string } | null }) =>
    item.titleLocalized?.[locale]?.trim() || item.title?.trim() || t('discovery.pins.missing');
}

/** "Home › Top", "Home › Recommended › slot 3", "Category: Quran › slot 1". */
export function usePlaceName(categories: DiscoveryAdminState['categories']) {
  const { t, locale } = useLanguage();
  return (place: PinPlace, slot?: number) => {
    let name: string;
    if (place.kind === 'top') name = t(`discovery.unified.places.top.${place.surface}` as MessageKey);
    else if (place.rail.startsWith('category:')) {
      const value = place.rail.slice('category:'.length);
      const c = categories.find((x) => x.value === value);
      name = t('discovery.unified.places.category', { name: c ? c.label[locale] : value });
    } else name = t(`discovery.unified.places.${place.rail}` as MessageKey);
    return slot === undefined ? name : t('discovery.unified.placeSlot', { place: name, slot: formatNumber(slot, locale) });
  };
}

/** Local "YYYY-MM-DDTHH:mm" (DateTimeField) ↔ ISO instant. */
export const toInstant = (local: string) => (local ? new Date(local).toISOString() : null);
export const toLocal = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
