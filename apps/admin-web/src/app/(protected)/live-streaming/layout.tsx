import type { ReactNode } from 'react';
import { AreaLayout } from '@/components/AreaLayout';

export const dynamic = 'force-dynamic';

/**
 * Live streaming (D3), split into tabs (owner 2026-12-20: a Save is the end of its page): which provider new live
 * streams go to in this environment with each provider's switches and caps, the channel overrides, the sessions, the
 * two providers compared, and the history. Reads for every admin; changes need live:manage.
 */
export default function LiveStreamingLayout({ children }: { children: ReactNode }) {
  return (
    <AreaLayout area="/live-streaming" title="live.title" subtitle="live.intro" noAccess="live.loadFailed" noAccessTestId="live-no-access" tabsLabel="subPages.live.label">
      {children}
    </AreaLayout>
  );
}
