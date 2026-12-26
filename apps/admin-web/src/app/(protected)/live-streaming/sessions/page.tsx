import { LiveTabPage } from '../LiveTabPage';

export const dynamic = 'force-dynamic';

/** Live streaming › Sessions: what is live now and what ended lately; move or end one. */
export default async function LiveSessionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <LiveTabPage tab="sessions" params={await searchParams} />;
}
