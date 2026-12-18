import { isValidContentId } from '@/lib/embed/params';
import { notFound, redirect } from 'next/navigation';

export default async function StudioChannelPage({ params }: { params: Promise<{ locale: string; channelId: string }> }) {
  const { locale, channelId } = await params;
  if (!isValidContentId(channelId)) notFound();
  redirect(`/${locale}/studio/${encodeURIComponent(channelId)}/dashboard`);
}
