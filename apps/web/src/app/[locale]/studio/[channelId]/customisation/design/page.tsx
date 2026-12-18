import { localizedChannelNames } from '@al-ummah/shared-types';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { DesignTab } from '@/components/studio/customisation/design/DesignTab';
import { getTranslations } from '@/lib/i18n';
import { requireStudioPage } from '@/lib/studio/server';

/** Customisation → Design (wiki AUN-CHANNEL-DESIGN §9): theme, modes, colour and fonts, with Draft, Publish and Undo. */
export default async function StudioDesignPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['customisation', 'design']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  const t = getTranslations(locale as 'en' | 'ar');
  return (
    <>
      <h1 className="sr-only">{t.studio.nav.customisation}</h1>
      <DesignTab channelId={channelId} channelName={(locale === 'ar' ? localizedChannelNames(access.channel).ar : undefined) || access.channel.name || ''} />
    </>
  );
}
