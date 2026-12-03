import { isValidContentId } from '@/lib/embed/params';
import { notFound } from 'next/navigation';
import { getChannelById } from '@/lib/api/channels';
import NewPlaylistPage from '@/components/playlists/NewPlaylistPage';

/** Manage Playlists › New playlist (the layout checks playlist.manage). */
export default async function ChannelNewPlaylistPage({ params }: { params: Promise<{ locale: string; id: string }> }) {
  const { id } = await params;
  if (!isValidContentId(id)) notFound();
  const channel = await getChannelById(id);
  if (!channel) notFound();

  return (
    <div>
      <div className="container mx-auto max-w-5xl px-4 py-8">
        <NewPlaylistPage channelId={id} embedded />
      </div>
    </div>
  );
}
