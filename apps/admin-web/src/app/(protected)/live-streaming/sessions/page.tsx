import { LiveTabPage } from '../LiveTabPage';

export const dynamic = 'force-dynamic';

/** Live streaming › Sessions: what is live now and what ended lately; move or end one. */
export default function LiveSessionsPage() {
  return <LiveTabPage tab="sessions" />;
}
