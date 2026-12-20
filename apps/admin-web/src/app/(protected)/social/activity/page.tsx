import { SocialTabPage } from '../SocialTabPage';

export const dynamic = 'force-dynamic';

/** Social posting › Activity: the last 7 days of posts and the latest failures. */
export default function SocialActivityPage() {
  return <SocialTabPage tab="activity" />;
}
