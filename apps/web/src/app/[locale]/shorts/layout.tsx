import { WatchShell } from '@/components/video/WatchShell';

/**
 * /[locale]/shorts: the page of all Shorts, and the full-screen player of one (components/shorts/ShortStage.tsx). The
 * player is in WatchShell, so it stays mounted from one Short to the next.
 */
export default function ShortsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="shorts-viewer" data-testid="shorts-viewer">
      <WatchShell short>{children}</WatchShell>
    </div>
  );
}
