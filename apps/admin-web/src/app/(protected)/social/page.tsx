import { redirectOldAnchor } from '@/lib/area-access';
import { SocialTabPage } from './SocialTabPage';
import { AreaAnchorRedirect } from '@/components/settings';

export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Social posting › Settings, the area's own page: the network switches and the X spend cap. Old links to a section open its tab. */
export default async function SocialPostingPage({ searchParams }: { searchParams: SearchParams }) {
  await redirectOldAnchor('/social', searchParams);
  return (
    <>
      <AreaAnchorRedirect area="/social" />
      <SocialTabPage tab="settings" />
    </>
  );
}
