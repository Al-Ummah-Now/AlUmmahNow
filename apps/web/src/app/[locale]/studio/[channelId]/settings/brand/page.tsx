import { BrandStudio } from '@/components/studio/brand/BrandStudio';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { requireStudioPage } from '@/lib/studio/server';

export default async function StudioBrandPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  const access = await requireStudioPage(channelId, ['settings', 'brand']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  return <BrandStudio key={channelId} channelId={channelId} />;
}
