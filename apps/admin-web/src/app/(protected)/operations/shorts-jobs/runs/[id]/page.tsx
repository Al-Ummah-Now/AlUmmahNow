import { ShortsJobPage } from '../../JobPage';

export const dynamic = 'force-dynamic';

/** One Short suggestion run (Operations › Shorts jobs). */
export default async function ShortSuggestionRunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ShortsJobPage kind="suggest" id={id} />;
}
