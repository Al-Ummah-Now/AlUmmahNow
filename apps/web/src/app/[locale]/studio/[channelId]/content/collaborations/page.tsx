import { CollaborationsTab } from '@/components/collaborations/CollaborationsTab';
import { collaborationTexts } from '@/components/collaborations/strings';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { isValidContentId } from '@/lib/embed/params';
import { requireStudioPage } from '@/lib/studio/server';

interface Props {
  params: Promise<{ locale: string; channelId: string }>;
  searchParams: Promise<{ view?: string | string[]; open?: string | string[] }>;
}

/** Content > Collaborations: invitations to other channels' videos, and the videos this channel joined. */
export default async function StudioCollaborationsPage({ params, searchParams }: Props) {
  const { locale, channelId } = await params;
  const { view, open } = await searchParams;
  const access = await requireStudioPage(channelId, ['content', 'collaborations']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  const linked = typeof open === 'string' && isValidContentId(open) ? open : undefined;
  const shown = view === 'joined' ? 'joined' : 'invitations';
  return (
    <>
      <h1 className="sr-only">{collaborationTexts(locale).tab}</h1>
      <CollaborationsTab key={`${shown}:${linked ?? ''}`} locale={locale} channelId={channelId} view={shown} open={linked} />
    </>
  );
}
