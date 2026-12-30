'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from '@/components/AppLink';
import { useRouter } from 'next/navigation';
import {
  formatDateTime, formatDurationWords, formatInteger, formatList, formatNumber, parseApiError,
  type DuplicateGroup, type DuplicateGroupSummary, type DuplicateJob, type DuplicateTrashItem,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { useConfirm } from '@/components/content/actions';
import { Chip, dangerButtonClass, primarySmallButtonClass, smallButtonClass } from '@/components/content/parts';
import { HelpCard } from '@/components/help/HelpCard';
import { Autocomplete } from '@/components/search/Autocomplete';
import { Select } from '@/components/select/Select';
import { useUrlState } from '@/hooks/useUrlState';
import { duplicateStrings } from './strings';

interface Page<T> { items: T[]; nextCursor: string | null; activeJobs: DuplicateJob[] }
interface GroupsPage extends Page<DuplicateGroupSummary> { lastScannedAt: string | null; canBulkRemove: boolean }

const card = 'min-w-0 space-y-3 rounded-lg border border-border bg-surface p-4';
const button = smallButtonClass + ' min-h-11';
const active = (job: DuplicateJob) => ['queued', 'running', 'retrying'].includes(job.status);
const titleFor = (video: { title: string; titleEn: string | null; titleAr: string | null }, language: 'en' | 'ar') =>
  (language === 'ar' ? video.titleAr : video.titleEn) ?? video.title;
const labels = ['exact', 'likely', 'possible'] as const;
const URL_STATE = { tab: ['trash'], confidence: labels, cross: ['1'], channelId: 'text', group: 'text' } as const;

function captionNames(codes: string[], language: 'en' | 'ar'): string {
  const names = new Intl.DisplayNames(language, { type: 'language', fallback: 'none' });
  const captions = codes.flatMap((code) => {
    try { return names.of(code) ?? []; } catch { return []; }
  });
  return formatList(language, captions);
}

function Thumbnail({ src }: { src: string | null }) {
  return <div data-testid="admin-duplicate-thumbnail" className="aspect-video rounded-md border border-border bg-surface bg-cover bg-center"
    style={src ? { backgroundImage: `url(${JSON.stringify(src)})` } : undefined} aria-hidden="true" />;
}

export function DuplicateAdminBoard({ canDelete }: { canDelete: boolean }) {
  const { locale } = useLanguage();
  const language = locale === 'ar' ? 'ar' : 'en';
  const ar = language === 'ar';
  const t = duplicateStrings[language];
  const crossLabel = ar ? 'تكرارات عبر القنوات' : 'Cross-channel matches';
  const sameLabel = ar ? 'التكرارات داخل القناة' : 'Within-channel matches';
  const jobLink = ar ? 'تفاصيل المهمة' : 'Job details';
  const { confirm, dialog } = useConfirm();
  const router = useRouter();
  const [url, setUrl] = useUrlState(URL_STATE);
  const tab = url.tab === 'trash' ? 'trash' : 'groups';
  const cross = url.cross === '1';
  const channel = url.channelId ?? '';
  const confidence = url.confidence ?? '';
  const [group, setGroup] = useState<DuplicateGroup | null>(null);
  const shown = useRef(group);
  shown.current = group;
  const [opening, setOpening] = useState(!!url.group);
  const [groups, setGroups] = useState<GroupsPage | null>(null);
  const [trash, setTrash] = useState<Page<DuplicateTrashItem> | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [job, setJob] = useState<DuplicateJob | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const call = useCallback(async <T,>(endpoint: string, body?: object, signal?: AbortSignal): Promise<T> => {
    const response = await fetch('/api/content/duplicates' + endpoint, {
      method: body ? 'POST' : 'GET', cache: 'no-store', signal,
      headers: { 'X-App-Locale': language, ...(body ? { 'Idempotency-Key': crypto.randomUUID(), 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await response.json().catch(() => null) as { success?: boolean; result?: T } | null;
    if (!response.ok || !payload?.success || payload.result === undefined) {
      const failure = parseApiError(response.status, payload);
      if (failure.code === 'feature_off') router.refresh();
      throw new Error(failure.message || t.error);
    }
    return payload.result;
  }, [language, router, t.error]);

  const load = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (channel) query.set('channelId', channel);
    if (cursor) query.set('cursor', cursor);
    setLoading(true); setError('');
    try {
      if (tab === 'groups') {
        if (confidence) query.set('confidence', confidence);
        if (cross) query.set('crossChannel', 'true');
        const result = await call<GroupsPage>('/groups?' + query, undefined, signal);
        if (signal?.aborted) return;
        setGroups((prior) => ({ ...result, items: cursor ? [...(prior?.items ?? []), ...result.items] : result.items }));
        if (result.activeJobs.length) setJob(result.activeJobs[0]);
      } else {
        const result = await call<Page<DuplicateTrashItem>>('/trash?' + query, undefined, signal);
        if (signal?.aborted) return;
        setTrash((prior) => ({ ...result, items: cursor ? [...(prior?.items ?? []), ...result.items] : result.items }));
        if (result.activeJobs.length) setJob(result.activeJobs[0]);
      }
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof Error ? cause.message : t.error);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [call, channel, confidence, cross, t.error, tab]);

  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, [load]);

  const show = useCallback((next: DuplicateGroup | null) => {
    setGroup(next); setChecked([]);
    setUrl({ group: next?.id });
  }, [setUrl]);

  // The address opens a group too: a reload, a shared link, or a link here without one
  const groupId = url.group;
  useEffect(() => {
    if (!groupId) { setGroup(null); return; }
    if (shown.current?.id === groupId) return;
    const controller = new AbortController();
    setOpening(true);
    call<DuplicateGroup>('/groups/' + encodeURIComponent(groupId), undefined, controller.signal).then(show, (cause: unknown) => {
      if (controller.signal.aborted) return;
      show(null);
      setError(cause instanceof Error ? cause.message : t.error);
    }).finally(() => { if (!controller.signal.aborted) setOpening(false); });
    return () => controller.abort();
  }, [call, groupId, show, t.error]);

  const jobId = job && active(job) ? job.id : null;
  useEffect(() => {
    if (!jobId) return;
    const controller = new AbortController();
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await call<DuplicateJob>('/jobs/' + encodeURIComponent(jobId), undefined, controller.signal);
        if (controller.signal.aborted) return;
        setJob(next);
        if (!active(next)) { void load(); return; }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : t.error);
      }
      delay = Math.min(delay * 1.7, 30000);
      timer = setTimeout(poll, delay * (0.85 + Math.random() * 0.3));
    };
    timer = setTimeout(poll, delay);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [call, jobId, load, t.error]);

  async function perform(run: () => Promise<void>) {
    setError(''); setBusy(true);
    try { await run(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t.error); }
    finally { setBusy(false); }
  }
  const page = tab === 'trash' ? trash : groups;
  const groupPath = group ? '/groups/' + encodeURIComponent(group.id) : '';
  const keeper = group?.pinnedKeeperId ?? group?.suggestedKeeperId;

  return <section className="space-y-4 px-1" data-testid="admin-duplicates">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="py-1 text-3xl font-bold text-fg">{group ? t.compare : tab === 'trash' ? t.trash : t.title}</h1>
        {!group && tab === 'groups' && groups && (groups.lastScannedAt || !groups.items.length) && <p className="text-sm text-fg-muted" data-testid="admin-duplicates-last-scanned">
          {groups?.lastScannedAt ? t.scanned + ' ' + formatDateTime(language, groups.lastScannedAt) : t.notScanned}
        </p>}</div>
      {!group && tab === 'groups' && <button className={primarySmallButtonClass + ' min-h-11'} type="button" disabled={busy || !!jobId} onClick={() => void perform(async () => {
        setJob(await call<DuplicateJob>('/scans', channel ? { channelId: channel } : {}));
      })}>{t.scan}</button>}
    </header>
    <div data-keep-clicks="" className="flex flex-wrap gap-2 border-b border-border pb-2">
      <button type="button" className={tab === 'groups' ? primarySmallButtonClass + ' min-h-11' : button} aria-pressed={tab === 'groups'} onClick={() => { show(null); setUrl({ tab: undefined }); }}>{t.title}</button>
      <button type="button" className={tab === 'trash' ? primarySmallButtonClass + ' min-h-11' : button} aria-pressed={tab === 'trash'} onClick={() => { show(null); setUrl({ tab: 'trash' }); }}>{t.trash}</button>
    </div>
    {job && <div role="status" className={card}>
      {jobId ? job.kind === 'scan' ? t.scanActive : t.jobActive : job.error?.message ?? (job.status === 'succeeded' ? t.jobDone : t.jobFailed)}
      <Link className="ms-3 underline" href={`/operations/jobs?targetKind=duplicates&targetId=${encodeURIComponent(job.targetId ?? job.id)}`}>{jobLink}</Link>
    </div>}
    {error && <div role="alert" className={card}><p>{error}</p><button type="button" className={button} onClick={() => void load()}>{t.retry}</button></div>}

    {group ? <div className="space-y-4 pb-24 md:pb-0">
      <button type="button" className={button} onClick={() => show(null)}>{t.back}</button>
      <div className="grid gap-3 md:grid-cols-2">
        {group.members.map((video) => <article key={video.id} className={card}>
          <Thumbnail src={video.thumbnailUrl} />
          <div className="own-dir min-h-6 text-sm text-fg-muted" dir="auto">
            {(ar ? video.channelNameAr : video.channelNameEn) ?? video.channelName}
          </div>
          <h2 className="own-dir break-words py-1 text-xl font-semibold" dir="auto">{titleFor(video, language)}</h2>
          {(ar ? video.titleEn : video.titleAr) && <p className="own-dir text-fg-muted" dir="auto" lang={ar ? 'en' : 'ar'}>{ar ? video.titleEn : video.titleAr}</p>}
          <div className="min-h-6">{keeper === video.id && <p className="text-sm">{t.keeper}</p>}</div>
          <dl className="space-y-2">
            {[
              [t.duration, video.durationSeconds == null ? t.missing : formatDurationWords(language, video.durationSeconds)],
              [t.size, video.sizeBytes == null ? t.missing : formatNumber(language, video.sizeBytes / (1024 * 1024), { maximumFractionDigits: 1 }) + (ar ? ' ميغابايت' : ' MB')],
              [t.views, formatInteger(language, video.views)],
              [t.uploaded, formatDateTime(language, video.uploadedAt)],
              [t.captions, captionNames(video.captionLanguages, language) || t.no],
              [t.chapters, video.hasChapters ? t.yes : t.no],
            ].map(([label, value]) => <div key={label} className="grid grid-cols-2 gap-2 border-t border-border pt-2">
              <dt className="text-fg-muted">{label}</dt><dd>{value}</dd>
            </div>)}
            <div className="grid grid-cols-2 gap-2 border-t border-border pt-2"><dt className="text-fg-muted">{t.playlists}</dt>
              <dd>{video.playlists.length ? video.playlists.map((playlist) => <span className="own-dir block" dir="auto" key={playlist.id}>{titleFor(playlist, language)}</span>) : t.no}</dd>
            </div>
          </dl>
          {!group.crossChannel && keeper !== video.id && <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
              setGroup(await call<DuplicateGroup>(groupPath + '/keep', { revision: group.revision, keeperId: video.id })); setChecked([]);
            })}>{t.keep}</button>
            {canDelete && video.canRemove && group.matches.some(({ leftId, rightId }) =>
              (leftId === keeper && rightId === video.id) || (rightId === keeper && leftId === video.id)) && <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" checked={checked.includes(video.id)} onChange={(event) => setChecked((items) =>
                event.target.checked ? [...items, video.id] : items.filter((id) => id !== video.id))} />{t.selected}
            </label>}
          </div>}
        </article>)}
      </div>
      <div data-keep-clear="" className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-20 flex flex-wrap gap-2 border-t border-border bg-surface p-3 md:static md:border-0 md:bg-transparent md:p-0" data-testid="admin-duplicate-actions">
        {canDelete && !group.crossChannel && <button type="button" className={dangerButtonClass + ' min-h-11'} disabled={busy || !checked.length} onClick={() => void perform(async () => {
          if (!(await confirm({ title: t.remove, body: t.removeHint, confirmLabel: t.remove, danger: true, testId: "confirm-admin-duplicate-remove" }))) return;
          setJob(await call<DuplicateJob>(groupPath + '/remove', { revision: group.revision, keeperId: keeper, removeIds: checked }));
          show(null);
        })}>{t.remove}</button>}
        <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
          await call(groupPath + '/dismiss', { revision: group.revision }); show(null); await load();
        })}>{t.dismiss}</button>
      </div>
    </div> : opening ? <p role="status" className={card}>{t.loading}</p> : <>
      <HelpCard as="div" help="videos.duplicate-filters" className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-surface p-4 pe-12">
        <Autocomplete kind="channel" mode="pick" label={t.channel} defaultValue={channel} onChange={(channelId) => setUrl({ channelId })} allowIds={false} />
        {tab === 'groups' && <>
          <div className="space-y-1"><span className="block text-sm text-fg-muted">{t.confidence}</span>
            <Select aria-label={t.confidence} className="min-h-11" value={confidence} onChange={(event) => setUrl({ confidence: event.target.value })}>
              <option value="">{t.anyConfidence}</option>{labels.map((label) => <option key={label} value={label}>{t[label]}</option>)}
            </Select></div>
          <button type="button" data-keep-clicks="" className={button} aria-pressed={cross} onClick={() => setUrl({ cross: cross ? undefined : '1' })}>{cross ? sameLabel : crossLabel}</button>
          {canDelete && groups?.canBulkRemove && !cross && <button type="button" disabled={busy || !!jobId} className={button} onClick={() => void perform(async () => {
            const preview = await call<{ previewId: string | null; groupCount: number; videoCount: number }>('/bulk/preview', channel ? { channelId: channel } : {});
            const description = t.bulkGroups + ' ' + formatInteger(language, preview.groupCount) + ' · ' + t.bulkExplanation + ' ' + formatInteger(language, preview.videoCount);
            if (!preview.previewId) { setError(description); return; }
            if (!(await confirm({ title: t.bulk, body: description, confirmLabel: t.remove, danger: true, testId: "confirm-admin-duplicate-bulk" }))) return;
            setJob(await call<DuplicateJob>('/bulk/remove', { previewId: preview.previewId }));
          })}>{t.bulk}</button>}
        </>}
      </HelpCard>
      {loading && <p role="status" className={card}>{t.loading}</p>}
      {!loading && !error && !page?.items.length && !page?.nextCursor && <p className={card}>{tab === 'trash' ? t.emptyTrash : t.empty}</p>}
      {tab === 'groups' ? groups?.items.map((item) => <article key={item.id} className={`${card} grid grid-cols-[6rem_1fr] items-center gap-3 sm:grid-cols-[8rem_1fr_auto]`}>
        <Thumbnail src={item.keeper.thumbnailUrl} />
        <div><Chip help="videos.duplicate-confidence" tone={item.confidence === 'exact' ? 'good' : item.confidence === 'likely' ? 'warn' : 'neutral'}>{t[item.confidence]}</Chip>
          <h2 className="own-dir mt-2 break-words text-lg font-semibold" dir="auto">{titleFor(item.keeper, language)}</h2>
          <ul className="mt-2 flex flex-wrap gap-2 text-sm text-fg-muted">{item.channels.map((channel) => <li key={channel.id}
            className="rounded-full border border-border px-2 py-0.5"><bdi>
            {(ar ? channel.nameAr : channel.nameEn) ?? channel.name}
          </bdi></li>)}</ul></div>
        <button type="button" className={`${button} col-start-2 sm:col-start-auto`} disabled={busy} onClick={() => void perform(async () => {
          show(await call<DuplicateGroup>('/groups/' + encodeURIComponent(item.id)));
        })}>{t.compare}</button>
      </article>) : trash?.items.map((item) => <article key={item.video.id} className={card}>
        <h2 className="own-dir break-words text-lg font-semibold" dir="auto">{titleFor(item.video, language)}</h2>
        <p className="text-sm text-fg-muted">{t.restoreBy} {formatDateTime(language, item.restorableUntil)}</p>
        {canDelete && item.canRestore && <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
          setJob(await call<DuplicateJob>('/trash/' + encodeURIComponent(item.video.id) + '/restore', {}));
        })}>{t.restore}</button>}
      </article>)}
      {page?.nextCursor && <button type="button" className={button} disabled={loading} onClick={() => void load(page.nextCursor ?? undefined)}>{t.more}</button>}
    </>}
    {dialog}
  </section>;
}
