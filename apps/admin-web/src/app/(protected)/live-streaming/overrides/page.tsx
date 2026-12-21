import { LiveTabPage } from '../LiveTabPage';

export const dynamic = 'force-dynamic';

/** Live streaming › Channel overrides: the channels that always use one provider, and the form that adds one. */
export default function LiveOverridesPage() {
  return <LiveTabPage tab="overrides" />;
}
