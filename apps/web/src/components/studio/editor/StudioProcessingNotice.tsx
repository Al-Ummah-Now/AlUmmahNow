'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from '@/components/common/AppLink';
import { Button } from '@/components/ui/button';
import { useFeatures } from '@/hooks/useFeatures';
import { useLanguage } from '@/hooks/useLanguage';
import type { VideoObject } from '@/interfaces';
import { fetchStudioVideoProcessing, reprocessVideoPage, STUDIO_PROCESSING_REFRESH_MS, studioContentKey, type StudioVideoProcessing } from '@/lib/studio/content-client';
import { studioReuploadHref } from '@/lib/studio/links';
import { reprocessErrorText, reprocessNotice } from '@/lib/studio/reprocess';

interface Props {
  channelId: string;
  locale: string;
  video: VideoObject;
  canReprocess: boolean;
}

export function StudioProcessingNotice({ channelId, locale, video, canReprocess }: Props) {
  const { t } = useLanguage();
  const { features } = useFeatures(channelId);
  const text = t.studio.videos.reprocess;
  const client = useQueryClient();
  const key = ['studio-video-processing', channelId, video.id] as const;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const { data } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchStudioVideoProcessing(video.id, signal),
    initialData: { studioStatus: video.studioStatus, studioTranscode: video.studioTranscode, processingFailure: video.processingFailure },
    staleTime: STUDIO_PROCESSING_REFRESH_MS,
    refetchInterval: (query) => query.state.data?.studioStatus === 'processing' ? STUDIO_PROCESSING_REFRESH_MS : false,
  });
  const retry = async () => {
    setBusy(true);
    setNotice('');
    try {
      const { results } = await reprocessVideoPage(channelId, { videoId: video.id });
      const outcomes = results.map(({ outcome }) => outcome);
      if (outcomes.includes('queued')) {
        await client.cancelQueries({ queryKey: key });
        client.setQueryData<StudioVideoProcessing>(key, { studioStatus: 'processing', studioTranscode: 'queued' });
      } else {
        setNotice(reprocessNotice(text, locale, outcomes, false));
        void client.invalidateQueries({ queryKey: key });
      }
    } catch (error) {
      setNotice(reprocessErrorText(text, error));
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: studioContentKey(channelId) });
    }
  };

  if (data.studioStatus === 'processing') {
    return <p role="status" className="rounded-md border border-border bg-card p-4 text-sm text-foreground" data-testid="studio-edit-processing">{data.studioTranscode === 'queued' ? text.queued : text.processing}</p>;
  }
  if (data.studioStatus !== 'failed' || !data.processingFailure) return null;
  const { reason, recovery } = data.processingFailure;
  return (
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-card p-4" data-testid="studio-edit-processing-failed">
      <div className="min-w-0">
        <h2 className="text-sm font-semibold text-foreground">{text.heading}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{text.reasons[reason]}</p>
      </div>
      {canReprocess && recovery === 'process_again' && (
        <Button type="button" variant="outline" className="min-h-11" onClick={() => void retry()} disabled={busy} data-testid="studio-edit-reprocess">
          {busy ? text.queueing : text.processAgain}
        </Button>
      )}
      {canReprocess && recovery === 'upload_again' && features.upload === true && (
        <Button asChild variant="outline" className="min-h-11">
          <Link href={studioReuploadHref(locale, channelId, video)}>{t.studio.videos.actions.retryUpload}</Link>
        </Button>
      )}
      {notice && <p className="w-full text-sm text-foreground" role="status">{notice}</p>}
    </section>
  );
}
