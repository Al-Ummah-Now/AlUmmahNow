import { AreaLayout } from '@/components/AreaLayout';

/**
 * Media pipeline (owner, 2026-12-01: "why processing is not made into 2 tab or even better why its video list not with
 * delivery"): one area for everything that happens to a video's files. Overview (the live transcoder and what the
 * background check flagged), Processing (every video's upload and R2 transcode in one list, with Sync, Retry and
 * Mark failed), Troubleshooting (one transcode's containers, queue and logs), Delivery (Bunny against R2: speed, cost
 * and the projection), Providers (playback order, the R2 settings), and the repairs of video files: Thumbnails, HDR
 * check, Formats, Uploads (every upload now and in the last 14 days), Stale uploads and R2 backfill. Each tab is its own route with its own data and permission.
 */
export default function MediaLayout({ children }: { children: React.ReactNode }) {
  return (
    <AreaLayout area="/media" title="mediaArea.title" subtitle="mediaArea.subtitle" noAccess="mediaArea.noAccess" noAccessTestId="media-no-access" tabsLabel="subPages.media.label">
      {children}
    </AreaLayout>
  );
}
