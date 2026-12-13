import history from '../../../../scripts/release/history-notes.json';
import type { ReleaseProduct } from './release-notes-source';

type Copy = Pick<ReleaseProduct, 'summary' | 'highlights'>;
const archived: Readonly<Record<string, Partial<Record<'site' | 'admin', Copy>>>> =
  history as Record<string, Partial<Record<'site' | 'admin', Copy>>>;

export function historicalReleaseCopy(tag: string, product: string): Copy | undefined {
  const entry = archived[tag];
  if (!entry || (product !== 'site' && product !== 'admin')) return undefined;
  if (entry[product]) return entry[product];

  const related = product === 'site' ? entry.admin : entry.site;
  if (!related) return undefined;
  const scope = product === 'site'
    ? { en: 'In Videos Admin', ar: 'في لوحة إدارة المرئيات' }
    : { en: 'On the site', ar: 'على الموقع' };
  return {
    summary: { en: `${scope.en} — ${related.summary.en}`, ar: `${scope.ar} — ${related.summary.ar}` },
    highlights: related.highlights,
  };
}
