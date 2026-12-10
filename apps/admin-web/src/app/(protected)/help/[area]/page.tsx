import Link from '@/components/AppLink';
import { notFound } from 'next/navigation';
import { getI18n } from '@/i18n/server';
import { helpArea, helpAreas, helpAreaSlugs } from '@/lib/help/content';
import { HelpSearch } from '@/components/help/HelpSearch';
import type { HelpSearchItem } from '@/lib/help/search';
import { HelpEntryCard, HelpFooterNote, HelpItemSections } from '@/components/help/HelpGuide';
import { helpItemAreaText, helpItemSearch, helpItemSections, isHelpItemArea } from '@/lib/help/items';

/**
 * One area of the admin guide (wiki AUN-ADMIN-HELP): a solid card per setting (as Platform settings), and
 * a section per card and sign of the area's pages (owner rule 2026-12-09), each at the anchor its "!" or
 * tooltip links to.
 */
export default async function AdminHelpAreaPage({ params }: { params: Promise<{ area: string }> }) {
  const { area: slug } = await params;
  const cards = isHelpItemArea(slug);
  if (!helpAreaSlugs().includes(slug) && !cards) notFound();
  const { t, locale } = await getI18n();
  const settingsArea = helpArea(locale, slug);
  const itemText = cards ? helpItemAreaText(t, slug) : null;
  const area = settingsArea ?? (cards && itemText ? { area: slug, route: '', title: itemText.title, intro: itemText.intro, settings: [] } : null);
  if (!area) notFound();
  const sections = cards ? helpItemSections(t, slug) : [];
  const items: HelpSearchItem[] = [...helpAreas(locale).flatMap((a) => a.settings.map((s) => ({ href: s.href, label: s.label, area: a.title, summary: s.summary }))), ...helpItemSearch(t)];

  return (
    <div className="max-w-5xl" data-testid="admin-help-area" data-area={area.area}>
      <nav aria-label={t('adminHelp.title')} className="mb-3 text-sm">
        <Link href="/help" className="text-link underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">
          {t('adminHelp.backToGuide')}
        </Link>
      </nav>
      <div className="mb-6 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{area.title}</h1>
        <p className="text-fg-muted mt-1">{area.intro}</p>
      </div>
      <HelpSearch items={items} />

      <nav aria-labelledby="help-toc-title" data-help-exempt="the guide's table of contents" className="aun-card-pad bg-surface border border-border mt-6 rounded-[var(--aun-radius-card)]" data-testid="help-toc">
        <h2 id="help-toc-title" className="text-sm font-semibold text-fg">
          {t('adminHelp.onThisPage')}
        </h2>
        <ul className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
          {[...area.settings, ...sections].map((s) => (
            <li key={s.id}>
              <a href={`#${s.anchor}`} className="text-sm text-link underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">
                {s.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <div className="mt-6 space-y-6">
        {area.settings.map((s) => (
          <HelpEntryCard key={s.id} entry={s} settingHref={`${area.route}`} />
        ))}
      </div>
      {cards && <HelpItemSections area={slug} sections={sections} />}
      <HelpFooterNote />
    </div>
  );
}
