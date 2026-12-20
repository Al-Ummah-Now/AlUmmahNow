import { DiscoveryTabPage } from '../DiscoveryTabPage';

export const dynamic = 'force-dynamic';

/** Discovery › Never shown: videos and channels kept out of every list, and the form that adds one. */
export default function DiscoveryExclusionsPage() {
  return <DiscoveryTabPage tab="exclusions" />;
}
