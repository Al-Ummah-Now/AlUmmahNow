import type { ReactNode } from 'react';
import { AreaDrafts } from '@/components/settings';

/** Comments and their settings: an edit in Settings survives a look at the list. */
export default function CommentsLayout({ children }: { children: ReactNode }) {
  return <AreaDrafts name="comments">{children}</AreaDrafts>;
}
