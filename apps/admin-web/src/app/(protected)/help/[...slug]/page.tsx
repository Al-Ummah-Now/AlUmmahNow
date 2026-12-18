import { helpItemSections, isHelpItemArea } from '@/lib/help/items';
import { HelpItemSections } from '@/components/help/HelpGuide';
import Link from '@/components/AppLink';
import { SectionLoadError } from '@/components/SectionLoadError';
import { notFound } from 'next/navigation';
import { getI18n } from '@/i18n/server';
import { helpAreaSlugs } from '@/lib/help/content';
import { loadGuide } from '@/lib/help/guide';
import { areaViews, listingPages, pageView, routeHelpSlug } from '@/lib/help/guide-model';
import { BuiltInHelpArea } from '@/components/help/BuiltInHelp';
import { HelpArticle } from '@/components/help/HelpArticle';
import { HelpPageList } from '@/components/help/HelpPageList';

const SLUG_PART = /^[A-Za-z0-9._-]{1,120}$/;

/**
 * /help/<slug>: one page of the admin guide (wiki AUN-ADMIN-HELP). A wiki article at its wiki path
 * (/help/costs/overview), an area as in the menu (/help/operations), or a listing (/help/glossary,
 * /help/runbooks, /help/tasks, /help/whats-new). Until the guide is synced, the built-in Platform settings
 * help keeps its address (/help/platform-settings), so every "Learn more" link works either way.
 */
export default async function AdminHelpSlugPage({ params }: { params: Promise<{ slug: string[] }> }) {
  const parts = (await params).slug;
  if (!parts.length || parts.length > 6 || !parts.every((p) => SLUG_PART.test(p))) notFound();
  const slug = parts.join('/');
  const { t, locale } = await getI18n();
  const loaded = await loadGuide(locale);

  if (loaded.state !== 'ready') {
    if (helpAreaSlugs().includes(slug) || isHelpItemArea(slug)) return <BuiltInHelpArea slug={slug} state={loaded.state} />;
    if (loaded.state === 'none') notFound();
    return (
      <section>
        <SectionLoadError testId="help-article-unavailable" message={t('adminHelp.panel.failed')} retry={t('common.retry')} />
        <Link href="/help" className="text-[var(--fanous-color-link)] underline">{t('adminHelp.panel.home')}</Link>
      </section>
    );
  }
  const { guide, copy } = loaded;
  const found = routeHelpSlug(guide, slug);
  if (!found) {
    if (isHelpItemArea(slug)) return <BuiltInHelpArea slug={slug} />;
    notFound();
  }
  const sections = isHelpItemArea(slug) ? <HelpItemSections area={slug} sections={helpItemSections(t, slug)} /> : null;

  if (found.kind === 'page') return <><HelpArticle page={pageView(guide, found.page)} copy={copy} />{sections}</>;
  if (found.kind === 'area') {
    const area = areaViews(guide).find((a) => a.id === found.area.id)!;
    return <><HelpPageList testId="help-area" title={area.title} intro={area.summary} pages={area.pages} empty={t('adminHelp.area.empty', { area: area.title })} groupByKind />{sections}</>;
  }
  const listing = found.listing;
  return (
    <HelpPageList
      testId="help-listing"
      title={t(`adminHelp.listings.${listing}.title`)}
      intro={t(`adminHelp.listings.${listing}.intro`)}
      pages={listingPages(guide, listing)}
      empty={t('adminHelp.listings.empty')}
    />
  );
}
