import { archived, type ReleaseCopy } from './release-notes-history-data';

export function historicalReleaseCopy(tag: string, product: string): ReleaseCopy | undefined {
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
