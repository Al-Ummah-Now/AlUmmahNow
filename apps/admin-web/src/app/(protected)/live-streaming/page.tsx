import { redirect } from 'next/navigation';
import { LiveTabPage } from './LiveTabPage';

export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Live streaming › Settings, the area's own page. A shared comparison (`?from=&to=&tests=`, from when this was one
 * page) opens on the Comparison tab.
 */
export default async function LiveSettingsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const query = new URLSearchParams();
  for (const key of ['from', 'to', 'tests']) if (typeof params[key] === 'string') query.set(key, params[key]);
  if (query.size) redirect(`/live-streaming/comparison?${query.toString()}`);
  return <LiveTabPage tab="settings" />;
}
