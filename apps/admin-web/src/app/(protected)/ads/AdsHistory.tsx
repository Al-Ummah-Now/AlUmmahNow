import type { AdminNames } from '@al-ummah/shared-types';
import { AuditEntryList } from '@/components/audit/AuditEntryList';
import { namesRequestOf } from '@/components/audit/audit-model';
import { HelpCard } from '@/components/help/HelpCard';
import { cardClass } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getNames } from '@/lib/api/audit';
import type { getAdsHistory } from '@/lib/api/ads';

/** The latest changes, of all ads or of one campaign. */
export async function AdsHistory({ history, one = false }: { history: Awaited<ReturnType<typeof getAdsHistory>>; one?: boolean }) {
  const { t, locale } = await getI18n();
  const { entries } = history;
  const known = entries.length ? await getNames(namesRequestOf(entries)) : null;
  const items: AdminNames['items'] = { ...known?.items };
  for (const [key, title] of Object.entries(history.names)) {
    const at = key.indexOf(':');
    items[key] = { kind: key.slice(0, at), id: key.slice(at + 1), found: true, title };
  }
  return (
    <HelpCard help="ads.history" className={cardClass} aria-labelledby="ads-history">
      <h2 id="ads-history" className="mb-3 text-lg font-semibold text-fg">{t('ads.tabs.history')}</h2>
      {entries.length ? <AuditEntryList entries={entries} names={{ users: known?.users ?? {}, items }} t={t} locale={locale} showTarget={!one} /> : <p className="text-fg-muted">{t('ads.history.empty')}</p>}
    </HelpCard>
  );
}
