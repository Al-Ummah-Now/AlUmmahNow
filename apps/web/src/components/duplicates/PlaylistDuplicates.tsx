'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatInteger, type DuplicateCollectionType, type DuplicateJob, type DuplicatePlaylistGroup } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useFeatures } from '@/hooks/useFeatures';
import { DuplicateApiError, duplicateJobActive, duplicateRequest, useDuplicateJob, type DuplicateLocale } from './client';
import { duplicateStrings } from './strings';

interface Props {
  locale: DuplicateLocale;
  type: DuplicateCollectionType;
  id: string;
  channelId?: string;
  onComplete: () => void;
}

interface CollectionPage {
  items: DuplicatePlaylistGroup[];
  revision: string;
  nextCursor: string | null;
  activeJobs: DuplicateJob[];
}

export function PlaylistDuplicates({ locale, type, id, channelId, onComplete }: Props) {
  const t = duplicateStrings[locale];
  const { ready, features } = useFeatures(type === 'channel' ? channelId : undefined);
  const { confirm, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<CollectionPage | null>(null);
  const [keepers, setKeepers] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [job, setJob] = useState<DuplicateJob | null>(null);
  const [error, setError] = useState('');
  const path = '/playlists/' + type + '/' + encodeURIComponent(id);
  const enabled = ready && (type === 'channel' ? features.studioDuplicates : features.duplicates);
  const onError = useCallback((cause: unknown) => {
    setError(cause instanceof DuplicateApiError ? cause.message : t.error);
    if (cause instanceof DuplicateApiError && cause.code === 'feature_off') setOpen(false);
  }, [t.error]);

  const load = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const answer = await duplicateRequest<CollectionPage>(locale, path + '/entries' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), undefined, signal);
      if (signal?.aborted) return;
      setPage((previous) => previous && cursor && previous.revision === answer.revision
        ? { ...answer, items: [...previous.items, ...answer.items] } : answer);
      if (!cursor) setKeepers({});
      if (answer.activeJobs.length) setJob(answer.activeJobs[0]);
    } catch (cause) {
      if (!signal?.aborted) onError(cause);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [locale, onError, path]);

  useEffect(() => {
    if (!enabled || !open) return;
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, [enabled, load, open]);

  const onJob = useCallback((next: DuplicateJob) => {
    setJob(next);
    if (next.status === 'succeeded') {
      void load();
      onComplete();
    }
  }, [load, onComplete]);
  useDuplicateJob(locale, job, onJob, onError);

  if (!enabled) return null;
  const active = job && duplicateJobActive(job);
  const label = type === 'channel' ? t.playlistFind : t.playlistRemove;
  let allowance = 100;
  const selection = (page?.items ?? []).flatMap((group) => {
    const keeperEntryId = keepers[group.videoId] ?? group.suggestedKeeperEntryId;
    const removeEntryIds = group.entries.filter(({ id: entry }) => entry !== keeperEntryId).slice(0, allowance).map(({ id: entry }) => entry);
    allowance -= removeEntryIds.length;
    return removeEntryIds.length ? [{ videoId: group.videoId, keeperEntryId, removeEntryIds }] : [];
  });

  async function remove() {
    if (!page || !selection.length || active) return;
    const count = selection.reduce((total, group) => total + group.removeEntryIds.length, 0);
    if (!(await confirm({ title: t.playlistRemove, description: t.entryCount + ' ' + formatInteger(locale, count),
      confirmLabel: t.playlistRemove, testId: 'confirm-playlist-duplicates' }))) return;
    setLoading(true);
    try {
      const next = await duplicateRequest<DuplicateJob>(locale, path + '/remove', { revision: page.revision, groups: selection });
      onJob(next);
    } catch (cause) { onError(cause); }
    finally { setLoading(false); }
  }

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="outline" data-testid="playlist-find-duplicates">{label}</Button></DialogTrigger>
    <DialogContent showClose={false} className="max-h-[85dvh] w-[calc(100%-2rem)] max-w-xl overflow-auto rounded-xl bg-card">
      <div className="flex items-center justify-between gap-2">
        <DialogTitle className="py-1">{t.entries}</DialogTitle>
        <DialogClose asChild><Button variant="ghost">{t.close}</Button></DialogClose>
      </div>
      <DialogDescription>{t.pickEntry}</DialogDescription>
      {error && <div role="alert"><p>{error}</p><Button variant="outline" onClick={() => void load()}>{t.retry}</Button></div>}
      {loading && <p role="status">{t.loading}</p>}
      {job && <p role="status">{active ? t.jobActive : job.error?.message ?? (job.status === 'succeeded' ? t.jobDone : t.jobFailed)}</p>}
      {!loading && !error && page && !page.items.length && <p>{t.entriesEmpty}</p>}
      {page?.items.map((group) => {
        const video = group.video;
        const title = video ? (locale === 'ar' ? video.titleAr : video.titleEn) ?? video.title : t.missing;
        return <fieldset key={group.videoId} aria-label={title} className="space-y-2 rounded-lg border border-border p-3">
          {group.entries.map((entry) => <label className="flex min-h-12 items-center gap-3 rounded-md border border-border p-2" key={entry.id}>
            <input type="radio" name={group.videoId} checked={(keepers[group.videoId] ?? group.suggestedKeeperEntryId) === entry.id}
              onChange={() => setKeepers((state) => ({ ...state, [group.videoId]: entry.id }))} />
            <span aria-hidden="true" className="aspect-video w-16 shrink-0 rounded bg-muted bg-cover bg-center"
              style={video?.thumbnailUrl ? { backgroundImage: `url(${JSON.stringify(video.thumbnailUrl)})` } : undefined} />
            <span className="min-w-0">
              <span className="own-dir block break-words font-medium" dir="auto">{title}</span>
              <span className="block text-sm text-muted-foreground">{t.position} {formatInteger(locale, entry.position)}</span>
            </span>
          </label>)}
        </fieldset>;
      })}
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" disabled={!selection.length || loading || !!active} onClick={() => void remove()}>{t.playlistRemove}</Button>
        {page?.nextCursor && <Button variant="outline" disabled={loading} onClick={() => void load(page.nextCursor ?? undefined)}>{t.more}</Button>}
      </div>
    </DialogContent>
    {dialog}
  </Dialog>;
}
