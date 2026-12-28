import { notFound } from 'next/navigation';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { SiteSettingsEditor } from '@/components/studio/site/SiteSettingsEditor';
import { SiteDomains } from '@/components/studio/site/SiteDomains';
import { SitePages } from '@/components/studio/site/SitePages';
import { requireStudioPage } from '@/lib/studio/server';
import { getStudioSite } from '@/lib/studio/site';

/** Studio → Site (wiki AUN-SCHOLAR-SITES §7.1, SS16): checklist, theme, brand, languages, menu, About, home, SEO, redirects, preview, pages and own domains (#1212). */
export default async function StudioSitePage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['site']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  const site = await getStudioSite(channelId);
  if (!site) notFound();
  // Pages and own domains act on their own, so they sit above the editor's Save, which ends the page
  return (
    <SiteSettingsEditor locale={locale} channelId={channelId} initial={site} collaborations={access.features.collaborations === true} channelName={access.channel.nameLocalized?.[locale] || access.channel.name}>
      <SitePages channelId={channelId} locale={locale} />
      {/* Own domains only while Cloudflare for SaaS is set up and the site allows one (hidden when off) */}
      {access.features.siteDomains === true && <SiteDomains channelId={channelId} locale={locale} />}
    </SiteSettingsEditor>
  );
}
