import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { StudioBackLink } from '@/components/studio/StudioBackLink';
import { SuggestedPlaylists } from '@/components/playlists/suggest/SuggestedPlaylists';
import { getTranslations } from '@/lib/i18n';
import { requireStudioPage } from '@/lib/studio/server';

/** Playlists → Suggested playlists (wiki AUN-PLAYLIST-SUGGEST). The component has the page's h1. */
export default async function StudioSuggestedPlaylistsPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['playlists', 'suggested']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  const t = getTranslations(locale as 'en' | 'ar');
  return (
    <div className="max-w-5xl">
      <StudioBackLink href={`/${locale}/studio/${encodeURIComponent(channelId)}/playlists`} label={t.studio.playlistsPage.back} />
      <SuggestedPlaylists channelId={channelId} />
    </div>
  );
}
