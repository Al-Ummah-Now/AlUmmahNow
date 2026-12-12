import { StudioDuplicates } from '@/components/duplicates/StudioDuplicates';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { requireStudioPage } from '@/lib/studio/server';

export default async function StudioDuplicatesPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['content', 'duplicates']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  return <StudioDuplicates locale={locale === 'ar' ? 'ar' : 'en'} channelId={channelId} />;
}
