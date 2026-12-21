'use client';

import { PageSave } from '@/components/common/PageSave';
import { useEffect, useState } from 'react';
import ThumbnailSelector, { unsignedFrameUrl } from '@/components/videoEdit/ThumbnailSelector';
import { useLanguage } from '@/hooks/useLanguage';
import type { VideoObject } from '@/interfaces';
import { getVideoById, updateVideo } from '@/lib/api/videos';
import type { ProcessingPhase } from '@/lib/upload/processing-status';

export function UploadedThumbnailChoices({ videoId, channelId, phase }: {
  videoId: string;
  channelId: string;
  phase: ProcessingPhase;
}) {
  const { t } = useLanguage();
  const [video, setVideo] = useState<VideoObject | null>();
  const [selected, setSelected] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (phase !== 'ready') return;
    let cancelled = false;
    void getVideoById(videoId, { channelId }, 'edit').then((result) => {
      if (!cancelled) setVideo(result);
    });
    return () => { cancelled = true; };
  }, [channelId, phase, videoId]);

  if (phase === 'failed') return null;
  if (!video) {
    return <p role="status" className="mt-4 text-sm">{video === null ? t.video.thumbnailChoicesUnavailable : t.video.thumbnailChoicesProcessing}</p>;
  }
  const current = video.thumbnailUrl || '';

  async function save() {
    if (!selected || saving) return;
    setSaving(true);
    setFailed(false);
    const result = await updateVideo(videoId, { thumbnailUrl: selected }, { channelId });
    setSaving(false);
    if (!result?.success) {
      setFailed(true);
      return;
    }
    setVideo((previous) => previous && { ...previous, thumbnailUrl: result.result?.video.thumbnailUrl ?? selected });
    setSaved(true);
  }

  return (
    <section className="my-6 space-y-3" data-testid="uploaded-thumbnail-choices">
      <ThumbnailSelector
        videoId={videoId}
        channelId={channelId}
        currentThumbnailUrl={current}
        thumbnailChoices={video.thumbnailChoices}
        selectedThumbnailChoice={video.selectedThumbnailChoice}
        videoWidth={video.width}
        videoHeight={video.height}
        onThumbnailChange={(url) => { setSelected(url); setSaved(false); setFailed(false); }}
      />
      <PageSave>
        {saved && <p role="status" className="text-sm">{t.video.thumbnailChoiceSaved}</p>}
        {failed && <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]">{t.errors.genericError}</p>}
        <button type="button" className="b b-primary" disabled={saving || !selected || unsignedFrameUrl(current) === selected} onClick={() => void save()}>
          {saving ? t.common.loading : t.common.save}
        </button>
      </PageSave>
    </section>
  );
}
