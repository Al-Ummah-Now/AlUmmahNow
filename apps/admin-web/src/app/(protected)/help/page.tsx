import Link from '@/components/AppLink';
import { getI18n } from '@/i18n/server';
import { helpAreas } from '@/lib/help/content';
import { HelpSearch } from '@/components/help/HelpSearch';
import { matchHelp, type HelpSearchItem } from '@/lib/help/search';
import { HelpFooterNote } from '@/components/help/HelpGuide';
import { HELP_ITEM_AREAS } from '@/lib/help/ids';
import { helpItemAreaText, helpItemSearch, helpItemSections } from '@/lib/help/items';

/**
 * The admin guide (wiki AUN-ADMIN-HELP): every settings area of the videos admin, searchable.
 * Every admin role can read it. ?q= lists the matching settings (Enter in the search box).
 */
export default async function AdminHelpPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { t, locale } = await getI18n();
  const raw = (await searchParams).q;
  const q = (Array.isArray(raw) ? raw[0] : raw)?.trim().slice(0, 200) ?? '';
  const areas = helpAreas(locale);
  // Settings, then every card and sign (owner rule 2026-12-09: each card's "!" links into the guide)
  const items: HelpSearchItem[] = [...areas.flatMap((a) => a.settings.map((s) => ({ href: s.href, label: s.label, area: a.title, summary: s.summary }))), ...helpItemSearch(t)];
  const matches = q ? matchHelp(items, q) : [];

  return (
    <div className="max-w-5xl" data-testid="admin-help">
      <div className="mb-6 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('adminHelp.title')}</h1>
        <p className="text-fg-muted mt-1">{t('adminHelp.subtitle')}</p>
      </div>
      <HelpSearch items={items} defaultValue={q} />

      {q && (
        <section data-help-exempt="the guide's own search results" className="aun-card-pad bg-surface border border-border mt-6 rounded-[var(--aun-radius-card)]" aria-labelledby="help-results-title" data-testid="help-results">
          <h2 id="help-results-title" className="text-lg font-semibold text-fg">
            {matches.length ? t('adminHelp.matches', { count: matches.length }) : t('adminHelp.noMatches', { query: q })}
          </h2>
          <ul className="mt-3 space-y-3">
            {matches.map((m) => (
              <li key={m.href}>
                <Link href={m.href} className="font-medium text-link underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">
                  {m.label}
                </Link>
                <span className="text-sm text-fg-muted"> · {m.area}</span>
                <p className="text-sm text-fg-muted">{m.summary.replace(/`/g, '')}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ul className="mt-6 grid gap-4 md:grid-cols-2" data-testid="help-areas">
        {areas.map((a) => (
          <li key={a.area} className="aun-card-pad bg-surface border border-border flex flex-col rounded-[var(--aun-radius-card)]" data-testid="help-area-card" data-area={a.area}>
            <h2 className="text-lg font-semibold text-fg">{a.title}</h2>
            <p className="mt-1 text-sm text-fg-muted">{t('adminHelp.areaCount', { count: a.settings.length })}</p>
            <p className="mt-3 text-sm text-fg">{a.intro}</p>
            <div className="aun-actions mt-auto pt-4">
              <Link href={`/help/${a.area}`} className="aun-btn aun-btn-filled" aria-label={`${t('adminHelp.openArea')}: ${a.title}`}>
                {t('adminHelp.openArea')}
              </Link>
            </div>
          </li>
        ))}
        {HELP_ITEM_AREAS.map((a) => {
          const text = helpItemAreaText(t, a);
          return (
            <li key={a} className="aun-card-pad bg-surface border border-border flex flex-col rounded-[var(--aun-radius-card)]" data-testid="help-area-card" data-area={a} data-help-exempt="the guide's own index: the card is the help">
              <h2 className="text-lg font-semibold text-fg">{text.title}</h2>
              <p className="mt-1 text-sm text-fg-muted">{t('help.ui.itemCount', { count: helpItemSections(t, a).length })}</p>
              <p className="mt-3 text-sm text-fg">{text.intro}</p>
              <div className="aun-actions mt-auto pt-4">
                <Link href={`/help/${a}`} className="aun-btn aun-btn-filled" aria-label={`${t('adminHelp.openArea')}: ${text.title}`}>
                  {t('adminHelp.openArea')}
                </Link>
              </div>
            </li>
          );
        })}
      </ul>
      <HelpFooterNote />
    </div>
  );
}
