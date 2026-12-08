import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { ShortsSuggestionsBoard } from '@/components/studio/shorts/ShortsSuggestionsBoard';
import { can } from '@/lib/studio/permissions';
import { requireStudioPage } from '@/lib/studio/server';

/**
 * Studio → Content → Short suggestions (wiki AUN-SHORTS-SUGGEST §9.3). Off (`shortsSuggest`): the
 * tab is hidden and this path is a 404 for every role. Roles that edit videos only; the channel's
 * automatic setting shows for owners and channel admins while `shortsSuggestAuto` is on.
 */
export default async function StudioShortSuggestionsPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['content', 'shorts-suggestions']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  return (
    <ShortsSuggestionsBoard
      locale={locale}
      channelId={channelId}
      canExtractShort={access.features.shortsExtract === true && can(access.role, 'video.edit') && can(access.role, 'video.upload')}
      canManageAuto={access.features.shortsSuggestAuto === true && can(access.role, 'channel.edit')}
    />
  );
}
