import { isValidContentId } from '@/lib/embed/params';
import { notFound } from 'next/navigation';
import { getChannelById } from '@/lib/api/channels';
import PlaylistManager from '@/components/PlaylistManager';

interface ChannelPlaylistsPageProps {
  params: Promise<{
    locale: string;
    id: string;
  }>;
}

/**
 * Channel Settings - Playlists: the channel's playlists. Who may open it
 * (owner, admin, editor: playlist.manage) is checked by the layout.
 */
export default async function ChannelPlaylistsPage({ params }: ChannelPlaylistsPageProps) {
  const { id } = await params;
  if (!isValidContentId(id)) notFound();
  const channel = await getChannelById(id);
  if (!channel) {
    notFound();
  }

  return (
    <div>
      <div className="container mx-auto max-w-5xl px-4 py-8">
        <PlaylistManager channelId={id} embedded />
      </div>
    </div>
  );
}
