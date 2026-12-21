import { LiveTabPage } from '../LiveTabPage';

export const dynamic = 'force-dynamic';

/** Live streaming › Comparison: the two providers side by side for a period (`?from=&to=&tests=`). */
export default async function LiveComparisonPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <LiveTabPage tab="comparison" params={await searchParams} />;
}
