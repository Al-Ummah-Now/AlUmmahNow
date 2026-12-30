/**
 * Where each database really runs, for Status › Checks: the data centre that answered a trivial
 * read when the page opened, and Cloudflare's label for the area. A server component.
 */
import type { DatabaseLocation } from '@al-ummah/shared-types';
import type { Translator } from '@/i18n/translate';
import type { MessageKey } from '@/i18n/translate';
import { cardClass } from '@/components/ui';
import { stackTable } from '@/components/stack-table';
import { HelpCard } from '@/components/help/HelpCard';

/** Cloudflare's areas that have a name in the messages; another one shows as its code */
const REGIONS = ['WNAM', 'ENAM', 'WEUR', 'EEUR', 'APAC', 'OC'];

export function DatabaseLocations({ locations, t }: { locations: DatabaseLocation[] | null; t: Translator }) {
  if (!locations?.length) return null;
  const unknown = <span className="text-fg-muted">{t('statusPage.places.unknown')}</span>;
  return (
    <HelpCard help="status.places" className={`${cardClass} mb-6`} aria-labelledby="status-places-title" data-testid="status-places">
      <h2 id="status-places-title" className="text-lg font-semibold text-fg mb-1">{t('statusPage.places.title')}</h2>
      <p className="text-sm text-fg-muted mb-3">{t('statusPage.places.note')}</p>
      <div className="relative">
        <table {...stackTable.table} className={`w-full text-sm ${stackTable.className}`}>
          <caption className="sr-only">{t('statusPage.places.title')}</caption>
          <thead {...stackTable.rowgroup}>
            <tr {...stackTable.row} className="text-fg-muted">
              <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.places.database')}</th>
              <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.places.place')}</th>
              <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.places.region')}</th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {locations.map((d) => (
              <tr {...stackTable.row} key={d.name} className="border-t border-border" data-testid="status-place-row" data-database={d.name} data-colo={d.colo ?? 'unknown'}>
                <th scope="row" {...stackTable.rowheader} className="p-2 text-start font-normal text-fg">{t(`statusPage.places.names.${d.name}` as MessageKey)}</th>
                <td {...stackTable.cell(t('statusPage.places.place'))} className="p-2 text-fg">{d.colo ? <bdi dir="ltr">{d.colo}</bdi> : unknown}</td>
                <td {...stackTable.cell(t('statusPage.places.region'))} className="p-2 text-fg-muted">
                  {!d.region ? unknown : REGIONS.includes(d.region) ? t(`statusPage.places.regions.${d.region}` as MessageKey) : <bdi dir="ltr">{d.region}</bdi>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </HelpCard>
  );
}
