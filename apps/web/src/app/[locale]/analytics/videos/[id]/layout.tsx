import { notFound } from 'next/navigation';
import { isValidContentId } from '@/lib/embed/params';

export default async function VideoAnalyticsLayout({ children, params }: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!isValidContentId(id)) notFound();
  return <>{children}</>;
}
