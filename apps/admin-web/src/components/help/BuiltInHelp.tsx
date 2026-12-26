/**
 * The help built into this admin (packages/admin-help: the Platform settings area), shown until the
 * guide is first synced from the wiki, or while admin-api cannot serve the synced copy. The same pages
 * as before the wiki guide, with a note saying which help this is.
 */
import Link from '@/components/AppLink';
import { BackToPage } from '@/components/BackToPage';
import { getI18n } from '@/i18n/server';
import { helpArea, helpAreas } from '@/lib/help/content';
import { HelpSearch } from '@/components/help/HelpSearch';
import { matchHelp, type HelpSearchItem } from '@/lib/help/search';
import { HelpEntryCard, HelpFooterNote, HelpItemSections } from '@/components/help/HelpGuide';

import { HELP_ITEM_AREAS } from '@/lib/help/ids';
import { helpItemAreaText, helpItemSearch, helpItemSections, isHelpItemArea } from '@/lib/help/items';

const card = 'aun-card-pad bg-surface border border-border rounded-[var(--aun-radius-card)]';

async function BuiltInNote({ state }: { state: 'none' | 'error' }) {
  const { t } = await getI18n();
  return (
    <p role="status" className={`${card} mb-6 text-sm text-fg-muted`} data-testid="help-built-in" data-state={state}>
      {state === 'none' ? t('adminHelp.builtIn.none') : t('adminHelp.builtIn.error')}
    </p>
  );
}

export async function BuiltInHelpHome({ q, state }: { q: string; state: 'none' | 'error' }) {
  const { t, locale } = await getI18n();
  const areas = helpAreas(locale);
  // Settings, then every card and sign (owner rule 2026-12-09: each card's "!" links into the guide)
  const items: HelpSearchItem[] = [...areas.flatMap((a) => a.settings.map((s) => ({ href: s.href, label: s.label, area: a.title, summary: s.summary }))), ...helpItemSearch(t)];
  const matches = q ? matchHelp(items, q) : [];

  return (
    <div className="max-w-5xl" data-testid="admin-help">
      <BackToPage area="/help">{t('adminHelp.back')}</BackToPage>
      <div className="mb-6 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('adminHelp.title')}</h1>
        <p className="text-fg-muted mt-1">{t('adminHelp.subtitle')}</p>
      </div>
      <BuiltInNote state={state} />
      <HelpSearch items={items} defaultValue={q} />

      {q && (
        <section data-help-exempt="Search results in the guide" className="aun-card-pad bg-surface border border-border mt-6 rounded-[var(--aun-radius-card)]" aria-labelledby="help-results-title" data-testid="help-results">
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

export async function BuiltInHelpArea({ slug, state }: { slug: string; state?: 'none' | 'error' }) {
  const cards = isHelpItemArea(slug);
  const { t, locale } = await getI18n();
  const settingsArea = helpArea(locale, slug);
  const itemText = cards ? helpItemAreaText(t, slug) : null;
  const area = settingsArea ?? (cards && itemText ? { area: slug, route: '', title: itemText.title, intro: itemText.intro, settings: [] } : null);
  if (!area) return null;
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
      {state && <BuiltInNote state={state} />}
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
