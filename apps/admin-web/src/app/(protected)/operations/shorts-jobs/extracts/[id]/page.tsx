import { ShortsJobPage } from '../../JobPage';

export const dynamic = 'force-dynamic';

/** One Shorts export (Operations › Shorts jobs). */
export default async function ShortExtractPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ShortsJobPage kind="extract" id={id} />;
}
