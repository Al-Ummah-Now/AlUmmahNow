import { isValidContentId } from '@/lib/embed/params';
import { notFound } from 'next/navigation';
import { getChannelById } from '@/lib/api/channels';
import PlaylistEditor from '@/components/playlists/PlaylistEditor';

interface Props {
  params: Promise<{ locale: string; id: string; playlistId: string }>;
  searchParams: Promise<{ job?: string }>;
}

/** Manage Playlists › one playlist: details, order and videos (the layout checks playlist.manage). */
export default async function ChannelPlaylistEditorPage({ params, searchParams }: Props) {
  const { id, playlistId } = await params;
  if (!isValidContentId(id) || !isValidContentId(playlistId)) notFound();
  const { job } = await searchParams;
  const channel = await getChannelById(id);
  if (!channel) notFound();
  const jobId = typeof job === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(job) ? job : undefined;

  return (
    <div>
      <div className="container mx-auto max-w-6xl px-4 py-8">
        <PlaylistEditor channelId={id} playlistId={playlistId} initialJobId={jobId} embedded />
      </div>
    </div>
  );
}
