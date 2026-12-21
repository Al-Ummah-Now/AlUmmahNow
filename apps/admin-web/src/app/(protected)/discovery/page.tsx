import { redirectOldAnchor } from '@/lib/area-access';
import { AreaAnchorRedirect } from '@/components/settings';
import { DiscoveryTabPage } from './DiscoveryTabPage';
import { DISCOVERY_ANCHORS } from './anchors';

export const dynamic = 'force-dynamic';

/** Discovery › Pins, the area's own page: every pinned video, what it does now, and the form that adds one. */
export default async function DiscoveryPinsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await redirectOldAnchor('/discovery', searchParams, DISCOVERY_ANCHORS);
  return (
    <>
      <AreaAnchorRedirect area="/discovery" extra={DISCOVERY_ANCHORS} />
      <DiscoveryTabPage tab="pins" />
    </>
  );
}
