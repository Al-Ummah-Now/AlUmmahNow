'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  formatDateTime, formatDurationWords, formatInteger, formatNumber, pluralCategory,
  type DuplicateConfidence, type DuplicateGroup, type DuplicateGroupSummary, type DuplicateJob,
  type DuplicateTrashItem, type DuplicateVideo,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useRouter, useSearchParams } from 'next/navigation';
import { duplicateJobActive, duplicateRequest, DuplicateApiError, useDuplicateJob, type DuplicateLocale } from './client';
import { duplicateStrings } from './strings';

interface GroupsPage { items: DuplicateGroupSummary[]; nextCursor: string | null; lastScannedAt: string | null; canBulkRemove: boolean; activeJobs: DuplicateJob[] }
interface TrashPage { items: DuplicateTrashItem[]; nextCursor: string | null; activeJobs: DuplicateJob[] }

const card = 'rounded-xl border border-border bg-card p-4';
const field = 'min-h-11 rounded-lg border border-border bg-card px-3 text-sm';
const confidenceLevels = ['exact', 'likely', 'possible'] as const;
const chipClass: Record<DuplicateConfidence, string> = {
  exact: 'text-[var(--fanous-color-success-text)]', likely: 'text-primary', possible: 'text-muted-foreground',
};
const titleFor = (x: { title: string; titleEn: string | null; titleAr: string | null }, language: DuplicateLocale) =>
  (language === 'ar' ? x.titleAr : x.titleEn) ?? x.title;

function videoCount(count: number, locale: DuplicateLocale): string {
  const number = formatInteger(locale, count);
  if (locale === 'en') return count === 1 ? '1 video' : number + ' videos';
  if (count === 1) return 'مرئي واحد';
  if (count === 2) return 'مرئيان';
  const plural = pluralCategory('ar', count);
  const label = plural === 'few' ? 'مرئيات' : plural === 'many' ? 'مرئيًا' : 'مرئي';
  return number + ' ' + label;
}

function Poster({ src }: { src: string | null }) {
  return <div className="aspect-video overflow-hidden rounded-md bg-muted">
    {src && <div className="h-full w-full bg-cover bg-center" style={{ backgroundImage: `url(${JSON.stringify(src)})` }} />}
  </div>;
}

function VideoFacts({ video, locale }: { video: DuplicateVideo; locale: DuplicateLocale }) {
  const t = duplicateStrings[locale];
  const size = video.sizeBytes == null ? t.missing : formatNumber(locale, video.sizeBytes / (1024 * 1024), { maximumFractionDigits: 1 }) +
    (locale === 'ar' ? ' ميغابايت' : ' MB');
  const names = new Intl.DisplayNames(locale, { type: 'language', fallback: 'none' });
  const captions = video.captionLanguages.flatMap((language) => {
    try { return names.of(language) ?? []; } catch { return []; }
  });
  const facts: Array<[string, string]> = [
    [t.duration, video.durationSeconds == null ? t.missing : formatDurationWords(locale, video.durationSeconds)],
    [t.size, size], [t.views, formatInteger(locale, video.views)], [t.uploaded, formatDateTime(locale, video.uploadedAt)],
    [t.captions, captions.length ? captions.join(locale === 'ar' ? '، ' : ', ') : t.no],
    [t.chapters, video.hasChapters ? t.yes : t.no],
  ];
  return <dl className="my-3">
    {facts.map(([label, value]) => <div key={label} className="grid grid-cols-2 gap-2 border-t border-border py-2">
      <dt className="text-muted-foreground">{label}</dt><dd>{value}</dd>
    </div>)}
    <div className="grid grid-cols-2 gap-2 border-t border-border py-2">
      <dt className="text-muted-foreground">{t.playlists}</dt>
      <dd>{video.playlists.length ? video.playlists.map((p) => <span className="own-dir block" dir="auto" key={p.id}>{titleFor(p, locale)}</span>) : t.no}</dd>
    </div>
  </dl>;
}

export function StudioDuplicates({ locale, channelId }: { locale: DuplicateLocale; channelId: string }) {
  const t = duplicateStrings[locale];
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [tab, setTab] = useState<'groups' | 'trash'>('groups');
  const [channel, setChannel] = useState(channelId);
  const [confidence, setConfidence] = useState('');
  const [groups, setGroups] = useState<GroupsPage | null>(null);
  const [trash, setTrash] = useState<TrashPage | null>(null);
  const [comparison, setComparison] = useState<DuplicateGroup | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [job, setJob] = useState<DuplicateJob | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);
  const [hidden, setHidden] = useState(false);
  const onError = useCallback((cause: unknown) => {
    setError(cause instanceof DuplicateApiError ? cause.message : t.error);
    if (cause instanceof DuplicateApiError && cause.code === 'feature_off') {
      setHidden(true);
      router.refresh();
    }
  }, [router, t.error]);

  const load = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (channel) query.set('channelId', channel);
    if (cursor) query.set('cursor', cursor);
    if (tab === 'groups' && confidence) query.set('confidence', confidence);
    setLoading(true);
    setError('');
    try {
      if (tab === 'trash') {
        const next = await duplicateRequest<TrashPage>(locale, '/trash?' + query, undefined, signal);
        if (signal?.aborted) return;
        setTrash((previous) => ({ ...next, items: cursor ? [...(previous?.items ?? []), ...next.items] : next.items }));
        if (next.activeJobs.length) setJob(next.activeJobs[0]);
      } else {
        const next = await duplicateRequest<GroupsPage>(locale, '/groups?' + query, undefined, signal);
        if (signal?.aborted) return;
        setGroups((previous) => ({ ...next, items: cursor ? [...(previous?.items ?? []), ...next.items] : next.items }));
        if (next.activeJobs.length) setJob(next.activeJobs[0]);
      }
    } catch (cause) {
      if (!signal?.aborted) onError(cause);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [channel, confidence, locale, onError, tab]);

  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, [load, version]);

  const onJob = useCallback((next: DuplicateJob) => {
    setJob(next);
    if (!duplicateJobActive(next)) refresh((value) => value + 1);
  }, []);
  useDuplicateJob(locale, job, onJob, onError);

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await run(); } catch (cause) { onError(cause); }
    finally { setBusy(false); }
  }

  async function compare(id: string) {
    await act(async () => {
      const group = await duplicateRequest<DuplicateGroup>(locale, '/groups/' + encodeURIComponent(id));
      setSelected([]);
      setComparison(group);
    });
  }

  // Studio Videos links a row to its group (?group=<id>, VIDEO-FILTERS.md §5): open that comparison once
  const linkedGroup = useSearchParams()?.get('group') ?? '';
  const [openedLink, setOpenedLink] = useState('');
  useEffect(() => {
    if (!linkedGroup || openedLink === linkedGroup) return;
    setOpenedLink(linkedGroup);
    void compare(linkedGroup);
    // compare is recreated every render; the link is followed once per group id
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedGroup, openedLink]);

  const active = job && duplicateJobActive(job);
  const page = tab === 'groups' ? groups : trash;
  if (hidden) return <p role="status">{error}</p>;
  return <section className="mx-auto max-w-6xl space-y-4 px-1" data-testid="studio-duplicates">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="py-1 text-3xl font-semibold">{comparison ? t.compare : tab === 'trash' ? t.trash : t.title}</h1>
        {!comparison && tab === 'groups' && <p className="text-sm text-muted-foreground">
          {groups?.lastScannedAt ? t.scanned + ' ' + formatDateTime(locale, groups.lastScannedAt) : t.notScanned}
        </p>}
      </div>
      {!comparison && tab === 'groups' && <Button disabled={busy || !!active} onClick={() => void act(async () => {
        onJob(await duplicateRequest<DuplicateJob>(locale, '/scans', channel ? { channelId: channel } : {}));
      })}>{t.scan}</Button>}
    </header>
    <nav className="flex flex-wrap gap-2 border-b border-border pb-2" aria-label={t.title}>
      <Button variant={tab === 'groups' ? 'secondary' : 'ghost'} aria-pressed={tab === 'groups'} onClick={() => { setComparison(null); setTab('groups'); }}>{t.title}</Button>
      <Button variant={tab === 'trash' ? 'secondary' : 'ghost'} aria-pressed={tab === 'trash'} onClick={() => { setComparison(null); setTab('trash'); }}>{t.trash}</Button>
    </nav>

    {job && <p role="status" className={card}>
      {active ? job.kind === 'scan' ? t.scanActive : t.jobActive : job.error?.message ?? (job.status === 'succeeded' ? t.jobDone : t.jobFailed)}
    </p>}
    {error && <div className={card} role="alert"><p>{error}</p>
      <Button variant="outline" onClick={() => void load()}>{t.retry}</Button>
    </div>}

    {comparison ? <div className="space-y-4 pb-24 md:pb-0">
      <Button variant="ghost" onClick={() => setComparison(null)}>{t.back}</Button>
      <div className="grid gap-3 md:grid-cols-2">
        {comparison.members.map((video) => {
          const keeperId = comparison.pinnedKeeperId ?? comparison.suggestedKeeperId;
          return <article className={card} key={video.id}>
            <Poster src={video.thumbnailUrl} />
            <div className="mt-2 min-h-9">
              {video.id === keeperId && <span className="rounded-full border border-border px-2 py-1 text-sm text-primary">{t.keeper}</span>}
            </div>
            <h2 className="own-dir break-words py-1 text-xl font-semibold" dir="auto">{titleFor(video, locale)}</h2>
            {(locale === 'ar' ? video.titleEn : video.titleAr) && <p dir="auto" lang={locale === 'ar' ? 'en' : 'ar'} className="own-dir text-muted-foreground">
              {locale === 'ar' ? video.titleEn : video.titleAr}
            </p>}
            <VideoFacts video={video} locale={locale} />
            <Button variant="outline" disabled={busy || video.id === keeperId} onClick={() => void act(async () => {
              const group = await duplicateRequest<DuplicateGroup>(locale, '/groups/' + encodeURIComponent(comparison.id) + '/keep',
                { revision: comparison.revision, keeperId: video.id });
              setComparison(group); setSelected([]);
            })}>{t.keep}</Button>
            {video.id !== keeperId && video.canRemove && comparison.matches.some(({ leftId, rightId }) =>
              (leftId === keeperId && rightId === video.id) || (rightId === keeperId && leftId === video.id)) &&
              <label className="mt-2 flex min-h-11 items-center gap-2">
                <input type="checkbox" checked={selected.includes(video.id)} onChange={(event) => setSelected((ids) =>
                  event.target.checked ? [...ids, video.id] : ids.filter((id) => id !== video.id))} />{t.selected}
              </label>}
          </article>;
        })}
      </div>
      <div className="fixed inset-x-0 bottom-(--tabbar-space) z-20 flex flex-wrap gap-2 border-t border-border bg-card p-3 pb-[calc(0.75rem+var(--bottom-inset))] md:static md:border-0 md:bg-transparent md:p-0" data-keep-clear="" data-testid="studio-duplicate-actions">
        <Button variant="destructive" disabled={busy || !selected.length} onClick={() => void act(async () => {
          if (!(await confirm({ title: t.remove, description: t.removeHint, confirmLabel: t.remove }))) return;
          onJob(await duplicateRequest<DuplicateJob>(locale, '/groups/' + encodeURIComponent(comparison.id) + '/remove', {
            revision: comparison.revision, keeperId: comparison.pinnedKeeperId ?? comparison.suggestedKeeperId, removeIds: selected,
          }));
          setComparison(null);
        })}>{t.remove}</Button>
        <Button variant="outline" disabled={busy} onClick={() => void act(async () => {
          await duplicateRequest(locale, '/groups/' + encodeURIComponent(comparison.id) + '/dismiss', { revision: comparison.revision });
          setComparison(null); refresh((value) => value + 1);
        })}>{t.dismiss}</Button>
      </div>
    </div> : <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <select className={field} aria-label={t.channel} value={channel} onChange={(event) => setChannel(event.target.value)}>
            <option value={channelId}>{t.thisChannel}</option><option value="">{t.allChannels}</option>
          </select>
          {tab === 'groups' && <select className={field} aria-label={t.confidence} value={confidence} onChange={(event) => setConfidence(event.target.value)}>
            <option value="">{t.anyConfidence}</option>
            {confidenceLevels.map((level) => <option key={level} value={level}>{t[level]}</option>)}
          </select>}
        </div>
        {tab === 'groups' && groups?.canBulkRemove && <Button variant="outline" disabled={busy || !!active} onClick={() => void act(async () => {
          const preview = await duplicateRequest<{ previewId: string | null; videoCount: number; groupCount: number }>(locale, '/bulk/preview', channel ? { channelId: channel } : {});
          const description = t.bulkGroups + ' ' + formatInteger(locale, preview.groupCount) + (locale === 'ar' ? '، ' : '. ') +
            t.bulkExplanation + ' ' + formatInteger(locale, preview.videoCount);
          if (!preview.previewId) { setError(description); return; }
          if (!(await confirm({ title: t.bulk, description, confirmLabel: t.remove }))) return;
          onJob(await duplicateRequest<DuplicateJob>(locale, '/bulk/remove', { previewId: preview.previewId }));
        })}>{t.bulk}</Button>}
      </div>
      {loading && <p role="status" className={card}>{t.loading}</p>}
      {!loading && !error && !page?.items.length && !page?.nextCursor && <p className={card}>{tab === 'trash' ? t.emptyTrash : t.empty}</p>}
      {tab === 'groups' ? groups?.items.map((group) => <article className={`${card} grid grid-cols-[5rem_1fr] items-center gap-3 sm:grid-cols-[7rem_1fr_auto]`} key={group.id}>
        <Poster src={group.keeper.thumbnailUrl} /><div>
          <span data-testid="duplicate-confidence" className={`rounded-full border border-current px-2 py-1 text-sm ${chipClass[group.confidence]}`}>{t[group.confidence]}</span>
          <h2 className="own-dir mt-2 break-words text-lg font-semibold" dir="auto">{titleFor(group.keeper, locale)}</h2>
          <p className="text-sm text-muted-foreground">{t.keeper}</p>
          <p className="text-sm text-muted-foreground">{videoCount(group.memberCount, locale)}</p>
          {!channel && group.channels.map(({ id, name, nameAr, nameEn }) => (
            <span className="me-2 text-sm text-muted-foreground" dir="auto" key={id}>{(locale === 'ar' ? nameAr : nameEn) ?? name}</span>
          ))}
        </div><Button variant="outline" className="col-start-2 min-h-11 sm:col-start-auto" disabled={busy} onClick={() => void compare(group.id)}>{t.compare}</Button>
      </article>) : trash?.items.map(({ video, restorableUntil, canRestore }) => <article className={`${card} grid grid-cols-[5rem_1fr] items-center gap-3 sm:grid-cols-[7rem_1fr_auto]`} key={video.id}>
        <Poster src={video.thumbnailUrl} /><div>
          <h2 className="own-dir break-words text-lg font-semibold" dir="auto">{titleFor(video, locale)}</h2>
          <p className="text-sm text-muted-foreground">{t.restoreBy} {formatDateTime(locale, restorableUntil)}</p></div>
        {canRestore && <Button variant="outline" disabled={busy} onClick={() => void act(async () => {
          onJob(await duplicateRequest<DuplicateJob>(locale, '/trash/' + encodeURIComponent(video.id) + '/restore', {}));
        })}>{t.restore}</Button>}
      </article>)}
      {page?.nextCursor && <Button variant="outline" disabled={loading} onClick={() => void load(page.nextCursor ?? undefined)}>{t.more}</Button>}
    </>}
    {dialog}
  </section>;
}
