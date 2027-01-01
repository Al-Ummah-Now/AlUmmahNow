import { CommunityGuidelinesPage } from '@/components/communityGuidelines';
import { getHiddenGuidelinesSections } from '@/lib/community-guidelines/hidden-sections';

// Read on each request: an admin can hide a section without a release
export const dynamic = 'force-dynamic';

export default async function CommunityGuidelinesRoute() {
  return <CommunityGuidelinesPage hidden={await getHiddenGuidelinesSections()} />;
}
