import { CollaborationSettings } from '@/components/collaborations/CollaborationSettings';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { getTranslations } from '@/lib/i18n';
import { requireStudioPage } from '@/lib/studio/server';

/** Settings > Collaborations: who may invite this channel, and where joined videos show. */
export default async function StudioCollaborationSettingsPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['settings', 'collaborations']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  return (
    <>
      <h1 className="sr-only">{getTranslations(locale as 'en' | 'ar').studio.nav.settings}</h1>
      <CollaborationSettings channelId={channelId} />
    </>
  );
}
