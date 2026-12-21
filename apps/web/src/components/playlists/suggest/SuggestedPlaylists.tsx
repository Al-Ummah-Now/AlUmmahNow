'use client';

/**
 * Studio › Playlists › Suggested (wiki AUN-PLAYLIST-SUGGEST › Screens): drafts from numbered series
 * and shared topics. Review opens the draft in place: untick videos, name it in English and Arabic,
 * choose visibility, create. Cards size by their container (@container), never by the viewport, so
 * a narrow panel never squeezes their text (#2528).
 */

import Link from '@/components/common/AppLink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Film, ListVideo, RefreshCw, Sparkles } from 'lucide-react';
import {
  formatInteger,
  playlistTextTooLong,
  quotedVideoTitle,
  suggestionTitlesByScript,
  type PlaylistSuggestion,
  type PlaylistSuggestionMember,
  type PlaylistSuggestionsPage,
  type PlaylistSuggestionSummary,
  type PlaylistSuggestJob,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { createManagedPlaylist } from '@/lib/api/playlists';
import { formatRelativeTime, formatVideoCount } from '@/lib/format/videoMeta';
import { joinMeta } from '@/lib/i18n/meta-separator';
import { reportError } from '@/lib/errors/reporter';
import '@/theme/playlist-tools.css';
import { fill, formatDuration } from '../text';
import { FIELD, LABEL, MUTED, NOTICE, TEXT } from '../styles';
import { suggestJobActive, suggestRequest, SuggestApiError, useSuggestJob } from './client';
import { suggestStrings, type SuggestLocale, type SuggestText } from './strings';
import { apiErrorMessage } from '@/lib/brand';

type Visibility = 'public' | 'unlisted' | 'private';

/** Studio › Playlists (or one playlist in it); PlaylistManager's managePlaylistsHref, kept here so the banner it renders adds no import cycle. */
export function studioPlaylistsHref(lang: string, channelId: string, playlistId?: string): string {
  const base = `/${lang}/studio/${encodeURIComponent(channelId)}/playlists`;
  return playlistId ? `${base}/${encodeURIComponent(playlistId)}` : base;
}

/** The title in the page's language when the creator wrote one, else the stored one (D16: user text keeps its language). */
export function suggestTitle(x: { title: string; titleEn: string | null; titleAr: string | null }, locale: SuggestLocale): string {
  return (locale === 'ar' ? x.titleAr : x.titleEn) || x.title;
}

function Thumb({ src, short }: { src: string | null; short?: boolean }) {
  return (
    <span className={`pl-thumb flex-none ${short ? 'pl-thumb-short' : ''}`}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" loading="lazy" />
      ) : <Film className="h-5 w-5" aria-hidden="true" />}
    </span>
  );
}

function Badges({ member, t }: { member: PlaylistSuggestionMember; t: SuggestText }) {
  const badges = [
    member.visibility === 'private' ? t.privateBadge : null,
    member.visibility === 'unlisted' ? t.unlistedBadge : null,
    member.isDraft ? t.draftBadge : null,
    member.scheduledPublishAt ? t.scheduledBadge : null,
    member.isShort ? t.shortBadge : null,
  ].filter(Boolean) as string[];
  if (!badges.length && !member.playlists.length) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {badges.map((b) => <span key={b} className="bdg pl-bdg-muted">{b}</span>)}
      {member.playlists.slice(0, 2).map((p) => (
        <span key={p.id} className="bdg pl-bdg-muted max-w-full truncate">{fill(t.inPlaylist, { name: quotedVideoTitle(p.title, 40) })}</span>
      ))}
    </span>
  );
}

function KindBadge({ kind, t }: { kind: PlaylistSuggestionSummary['kind']; t: SuggestText }) {
  return <span className={`bdg ${kind === 'series' ? 'bdg-ok' : 'pl-bdg-muted'}`} data-testid="suggestion-kind">{kind === 'series' ? t.kindSeries : t.kindTopic}</span>;
}

function countLabel(count: number, locale: SuggestLocale, t: SuggestText): string {
  return count === 1 ? t.bannerOne : fill(t.banner, { count: formatInteger(locale, count) });
}

interface ReviewProps {
  locale: SuggestLocale;
  channelId: string;
  suggestion: PlaylistSuggestion;
  onCreated: (playlistId: string) => void;
}

/** The draft: ordered members with ticks, names in both languages, visibility, Create. */
function SuggestionReview({ locale, channelId, suggestion, onCreated }: ReviewProps) {
  const t = suggestStrings[locale];
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(suggestion.members.map((m) => m.id)));
  // Each name in the field of its own script: an Arabic draft never fills the English field (owner 2026-12-15)
  const [drafted] = useState(() => suggestionTitlesByScript(suggestion));
  const [titleEn, setTitleEn] = useState(drafted.en);
  const [titleAr, setTitleAr] = useState(drafted.ar);
  const [visibility, setVisibility] = useState<Visibility>('public');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const all = suggestion.members.length > 0 && ticked.size === suggestion.members.length;
  const idBase = `suggest-${suggestion.id}`;

  const create = async () => {
    const en = titleEn.trim();
    const ar = titleAr.trim();
    if (!en && !ar) { setProblem(t.nameRequired); return; }
    const tooLong = playlistTextTooLong({ titles: [en, ar] });
    if (tooLong) { setProblem(apiErrorMessage(tooLong, 400, locale)); return; }
    const videoIds = suggestion.members.filter((m) => ticked.has(m.id)).map((m) => m.id);
    if (!videoIds.length) { setProblem(t.noneTicked); return; }
    setSaving(true);
    setProblem(null);
    try {
      const title = en || ar;
      const answer = await createManagedPlaylist({
        name: title, title,
        titleLocalized: { ...(en ? { en } : {}), ...(ar ? { ar } : {}) },
        isPublic: visibility === 'public', visibility, sortMode: 'manual', videoIds,
      }, { channelId });
      if (!answer.ok) throw new Error('Creating a suggested playlist failed: ' + String(answer.status));
      const playlistId = answer.data.playlist.id;
      // Recording it only hides the card; the playlist exists either way (spec D11)
      await suggestRequest(locale, '/' + encodeURIComponent(suggestion.id) + '/accept', { channelId, playlistId })
        .catch((error) => reportError(error, { extra: { step: 'playlist-suggestion-accept', channelId } }));
      onCreated(playlistId);
    } catch (error) {
      const ref = reportError(error, { shown: true, extra: { step: 'playlist-suggestion-create', channelId, count: videoIds.length } });
      setProblem(t.createFailed + (ref ? ` (${ref})` : ''));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-4 space-y-4 border-t border-[var(--fanous-color-divider)] pt-4" data-testid="suggestion-review">
      <div className="grid gap-3 @2xl:grid-cols-2">
        <div>
          <label htmlFor={`${idBase}-en`} className={LABEL}>{t.titleEn}</label>
          <input id={`${idBase}-en`} className={FIELD} dir="ltr" lang="en" value={titleEn} onChange={(e) => setTitleEn(e.target.value)} data-testid="suggestion-title-en" />
        </div>
        <div>
          <label htmlFor={`${idBase}-ar`} className={LABEL}>{t.titleAr}</label>
          <input id={`${idBase}-ar`} className={FIELD} dir="rtl" lang="ar" value={titleAr} onChange={(e) => setTitleAr(e.target.value)} data-testid="suggestion-title-ar" />
        </div>
      </div>
      <div>
        <span id={`${idBase}-visibility`} className={LABEL}>{t.visibility}</span>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby={`${idBase}-visibility`}>
          {(['public', 'unlisted', 'private'] as const).map((v) => (
            <button key={v} type="button" className="chip" aria-pressed={visibility === v}
              onClick={() => setVisibility(v)} data-testid={`suggestion-visibility-${v}`}>{t[v]}</button>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className={`text-sm font-semibold ${TEXT}`}>{t.videosHeading}</h3>
          <label className={`relative inline-flex cursor-pointer items-center gap-2 text-sm font-medium ${TEXT}`}>
            <input type="checkbox" className="peer pl-hit" checked={all} onChange={() => setTicked(all ? new Set() : new Set(suggestion.members.map((m) => m.id)))} data-testid="suggestion-select-all" />
            <span className="ck pl-ck" data-on={all || undefined} aria-hidden="true">{all && <Check />}</span>
            {t.selectAll}
          </label>
        </div>
        <ol className="grid gap-1 @3xl:grid-cols-2" data-testid="suggestion-members">
          {suggestion.members.map((member) => {
            const on = ticked.has(member.id);
            const title = suggestTitle(member, locale);
            const duration = formatDuration(member.durationSeconds, locale);
            return (
              <li key={member.id}>
                <label className="pl-row relative flex cursor-pointer items-center gap-3 p-2" data-selected={on || undefined} data-testid="suggestion-member" data-video-id={member.id}>
                  <input type="checkbox" className="peer pl-hit" checked={on} aria-label={title}
                    onChange={() => setTicked((prev) => { const next = new Set(prev); if (next.has(member.id)) next.delete(member.id); else next.add(member.id); return next; })} />
                  <span className="ck pl-ck flex-none" data-on={on || undefined} aria-hidden="true">{on && <Check />}</span>
                  <span className="relative">
                    <Thumb src={member.thumbnailUrl} short={member.isShort} />
                    {duration && <span className="pl-dur">{duration}</span>}
                  </span>
                  <span className="min-w-0 flex-1">
                    {member.number !== null && <span className={`block text-xs font-semibold ${MUTED}`}>{fill(t.number, { n: formatInteger(locale, member.number) })}</span>}
                    <span dir="auto" className={`own-dir line-clamp-2 text-sm font-medium ${TEXT}`}>{title}</span>
                    <Badges member={member} t={t} />
                  </span>
                </label>
              </li>
            );
          })}
        </ol>
        {suggestion.moreCount > 0 && <p className={`mt-2 text-sm ${MUTED}`}>{fill(t.more, { count: formatInteger(locale, suggestion.moreCount) })}</p>}
      </div>
      {problem && <p role="alert" className={`rounded-[var(--r-md)] px-4 py-3 text-sm ${NOTICE.error}`}>{problem}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="b b-primary" disabled={saving || ticked.size === 0} onClick={() => void create()} data-testid="suggestion-create">
          {saving ? t.creating : fill(t.createCount, { count: formatInteger(locale, ticked.size) })}
        </button>
      </div>
    </div>
  );
}

interface CardProps {
  locale: SuggestLocale;
  channelId: string;
  item: PlaylistSuggestionSummary;
  busy: boolean;
  onDismiss: (item: PlaylistSuggestionSummary) => void;
  onRestore: (item: PlaylistSuggestionSummary) => void;
  onCreated: (item: PlaylistSuggestionSummary, playlistId: string) => void;
}

function SuggestionCard({ locale, channelId, item, busy, onDismiss, onRestore, onCreated }: CardProps) {
  const t = suggestStrings[locale];
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<PlaylistSuggestion | null>(null);
  const [failed, setFailed] = useState(false);
  const title = suggestTitle(item, locale);
  const other = locale === 'ar' ? item.titleEn : item.titleAr;

  const toggle = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (detail) return;
    setFailed(false);
    try {
      setDetail(await suggestRequest<PlaylistSuggestion>(locale, '/' + encodeURIComponent(item.id) + '?channelId=' + encodeURIComponent(channelId)));
    } catch (error) {
      reportError(error, { shown: true, extra: { step: 'playlist-suggestion-detail', channelId } });
      setFailed(true);
    }
  };

  return (
    <li className="c @container" data-testid="suggestion-card" data-suggestion-id={item.id}>
      <div className="flex flex-col gap-3 @md:flex-row @md:items-start">
        <div className="grid w-full flex-none grid-cols-4 gap-1 @md:w-48 @md:grid-cols-2" aria-hidden="true">
          {item.previews.slice(0, 4).map((p) => (
            <span key={p.id} className="aspect-video overflow-hidden rounded-[var(--r-sm)] bg-[var(--fanous-color-surface-2,var(--fanous-color-divider))]">
              {p.thumbnailUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={p.thumbnailUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
              )}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <KindBadge kind={item.kind} t={t} />
            <span className={`text-sm ${MUTED}`} data-testid="suggestion-meta">
              {joinMeta(locale, [
                formatVideoCount(item.memberCount, locale),
                item.numbers ? fill(t.numberRange, { first: formatInteger(locale, item.numbers.first), last: formatInteger(locale, item.numbers.last) }) : null,
              ], '·')}
            </span>
          </div>
          <h2 className={`mt-1 break-words text-lg font-semibold ${TEXT}`} data-testid="suggestion-title"><bdi>{title}</bdi></h2>
          {other && other !== title && <p className={`break-words text-sm ${MUTED}`}><bdi lang={locale === 'ar' ? 'en' : 'ar'}>{other}</bdi></p>}
          <div className="mt-3 flex flex-wrap gap-2">
            {item.dismissed ? (
              <button type="button" className="b b-secondary b-sm" disabled={busy} onClick={() => onRestore(item)} data-testid="suggestion-restore">{t.showAgain}</button>
            ) : (
              <>
                <button type="button" className="b b-primary b-sm" aria-expanded={open} onClick={() => void toggle()} data-testid="suggestion-review-toggle">{open ? t.hide : t.review}</button>
                <button type="button" className="b b-ghost b-sm" disabled={busy} onClick={() => onDismiss(item)} data-testid="suggestion-dismiss">{t.notNow}</button>
              </>
            )}
          </div>
        </div>
      </div>
      {open && !item.dismissed && (
        failed ? (
          <div role="alert" className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-md)] px-4 py-3 text-sm ${NOTICE.error}`}>
            <span>{t.loadFailed}</span>
            <button type="button" className="b b-secondary b-sm" onClick={() => { setOpen(false); void toggle(); }}>{t.tryAgain}</button>
          </div>
        ) : detail ? (
          <SuggestionReview locale={locale} channelId={channelId} suggestion={detail} onCreated={(id) => onCreated(item, id)} />
        ) : (
          <ul className="mt-4 grid gap-2" aria-busy="true">{[0, 1, 2].map((i) => <li key={i} className="flex items-center gap-3"><span className="sk h-12 w-20" /><span className="sk h-4 flex-1" /></li>)}</ul>
        )
      )}
    </li>
  );
}

export function SuggestedPlaylists({ channelId }: { channelId: string }) {
  const { lang, isRTL } = useLanguage();
  const locale: SuggestLocale = lang === 'ar' ? 'ar' : 'en';
  const t = suggestStrings[locale];
  const [status, setStatus] = useState<'open' | 'dismissed'>('open');
  const [page, setPage] = useState<PlaylistSuggestionsPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<PlaylistSuggestJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);
  const [version, refresh] = useState(0);
  // The switch went off: the API's own localized message, and nothing to press
  const [off, setOff] = useState(false);

  const load = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    const query = new URLSearchParams({ channelId, status });
    if (cursor) query.set('cursor', cursor);
    try {
      const next = await suggestRequest<PlaylistSuggestionsPage>(locale, '?' + query, undefined, signal);
      if (signal?.aborted) return;
      setPage((prev) => (cursor && prev ? { ...next, items: [...prev.items, ...next.items] } : next));
      if (next.activeJob) setJob(next.activeJob);
    } catch (cause) {
      if (signal?.aborted) return;
      reportError(cause, { shown: true, extra: { step: 'playlist-suggestions-load', channelId } });
      const featureOff = cause instanceof SuggestApiError && cause.code === 'feature_off';
      setOff(featureOff);
      setError(featureOff ? cause.message : t.loadFailed);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [channelId, locale, status, t.loadFailed]);

  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, [load, version]);

  const onJob = useCallback((next: PlaylistSuggestJob) => {
    setJob(next);
    if (!suggestJobActive(next)) refresh((v) => v + 1);
  }, []);
  const onJobError = useCallback((cause: unknown) => {
    reportError(cause, { extra: { step: 'playlist-suggestions-job', channelId } });
  }, [channelId]);
  useSuggestJob(locale, channelId, job, onJob, onJobError);

  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await run(); } catch (cause) {
      reportError(cause, { shown: true, extra: { step: 'playlist-suggestions-action', channelId } });
      if (cause instanceof SuggestApiError && cause.code === 'feature_off') setOff(true);
      setError(cause instanceof SuggestApiError ? cause.message : t.loadFailed);
    } finally { setBusy(false); }
  };
  const drop = (id: string) => setPage((prev) => (prev ? { ...prev, items: prev.items.filter((i) => i.id !== id) } : prev));

  const searching = suggestJobActive(job);
  const failedJob = job && job.status === 'failed';
  const items = page?.items ?? [];
  const checked = useMemo(() => (page?.lastScannedAt ? fill(t.lastChecked, { time: formatRelativeTime(page.lastScannedAt, locale) }) : t.neverChecked), [page?.lastScannedAt, locale, t]);

  return (
    <section className="@container space-y-5" dir={isRTL ? 'rtl' : 'ltr'} data-testid="suggested-playlists">
      <header className="flex flex-col gap-3 @2xl:flex-row @2xl:items-start @2xl:justify-between">
        <div className="min-w-0">
          <h1 className={`text-2xl font-bold ${TEXT}`}>{t.title}</h1>
          <p className={`mt-1 max-w-prose ${MUTED}`}>{t.intro}</p>
          {!off && <p className={`mt-1 text-sm ${MUTED}`} data-testid="suggestions-last-checked">{searching ? t.searching : checked}</p>}
        </div>
        {!off && <button type="button" className="b b-secondary flex-none self-start" disabled={busy || searching} data-testid="suggestions-find"
          onClick={() => void act(async () => { setJob(await suggestRequest<PlaylistSuggestJob>(locale, '/scans', { channelId })); })}>
          <RefreshCw className={`h-4 w-4 ${searching ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
          {t.find}
        </button>}
      </header>

      {!off && <div role="group" aria-label={t.filterLabel} className="flex flex-wrap gap-2">
        {(['open', 'dismissed'] as const).map((s) => (
          <button key={s} type="button" className="chip" aria-pressed={status === s} onClick={() => setStatus(s)} data-testid={`suggestions-filter-${s}`}>{s === 'open' ? t.open : t.dismissed}</button>
        ))}
      </div>}

      <div role="status" aria-live="polite" className="sr-only">{searching ? t.searching : ''}</div>
      {failedJob && <p role="alert" className={`rounded-[var(--r-md)] px-4 py-3 text-sm ${NOTICE.error}`}>{job?.error?.message ?? t.scanFailed}</p>}
      {created && (
        <div role="status" className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-md)] px-4 py-3 text-sm ${NOTICE.success}`} data-testid="suggestion-created">
          <span className="min-w-0 font-semibold">{fill(t.created, { name: '\u2068' + created.title + '\u2069' })}</span>
          <Link href={studioPlaylistsHref(lang, channelId, created.id)} className="b b-secondary b-sm">{t.openPlaylist}</Link>
        </div>
      )}
      {error && (
        <div role="alert" className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-md)] px-4 py-3 text-sm ${NOTICE.error}`}>
          <span>{error}</span>
          {!off && <button type="button" className="b b-secondary b-sm" onClick={() => refresh((v) => v + 1)}>{t.tryAgain}</button>}
        </div>
      )}

      {loading && !page ? (
        <ul className="grid gap-3" aria-busy="true">
          {[0, 1].map((i) => <li key={i} className="c flex gap-4"><span className="sk h-24 w-48 flex-none" /><span className="flex-1 space-y-2"><span className="sk block h-4 w-1/3" /><span className="sk block h-5 w-2/3" /></span></li>)}
        </ul>
      ) : off ? null : items.length === 0 && !error ? (
        <div className="empty c" data-testid="suggestions-empty">
          {status === 'open' ? <Sparkles className="h-10 w-10" aria-hidden="true" /> : <ListVideo className="h-10 w-10" aria-hidden="true" />}
          <p className={`font-semibold ${TEXT}`}>{status === 'open' ? t.emptyTitle : t.emptyDismissed}</p>
          {status === 'open' && <p className={MUTED}>{t.emptyBody}</p>}
        </div>
      ) : (
        <ul className="grid gap-3" data-testid="suggestions-list">
          {items.map((item) => (
            <SuggestionCard
              key={item.id}
              locale={locale}
              channelId={channelId}
              item={item}
              busy={busy}
              onDismiss={(it) => void act(async () => {
                await suggestRequest(locale, '/' + encodeURIComponent(it.id) + '/dismiss', { channelId, revision: it.revision });
                drop(it.id);
              })}
              onRestore={(it) => void act(async () => {
                await suggestRequest(locale, '/' + encodeURIComponent(it.id) + '/restore', { channelId });
                drop(it.id);
              })}
              onCreated={(it, playlistId) => { drop(it.id); setCreated({ id: playlistId, title: suggestTitle(it, locale) }); }}
            />
          ))}
        </ul>
      )}
      {page?.nextCursor && !off && (
        <button type="button" className="b b-secondary" disabled={loading} onClick={() => void load(page.nextCursor ?? undefined)}>{t.loadMore}</button>
      )}
    </section>
  );
}

/**
 * Studio › Playlists: the way into Suggested, always there for whoever may manage the channel's playlists (D20)
 * (owner 2026-12-15: an older channel, never searched, showed nothing). "3 suggested playlists · Review"
 * when there are some; while a search runs, its progress; else "Find suggestions", which starts one.
 */
export function SuggestedPlaylistsBanner({ channelId }: { channelId: string }) {
  const { lang } = useLanguage();
  const locale: SuggestLocale = lang === 'ar' ? 'ar' : 'en';
  const t = suggestStrings[locale];
  const [page, setPage] = useState<PlaylistSuggestionsPage | null>(null);
  const [job, setJob] = useState<PlaylistSuggestJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [version, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    suggestRequest<PlaylistSuggestionsPage>(locale, '?' + new URLSearchParams({ channelId, limit: '50' }), undefined, controller.signal)
      .then((next) => { setPage(next); setJob(next.activeJob); setLoaded(true); })
      // The entry stays (Find suggestions, the link); the Suggested page itself reports a failed load
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLoaded(true);
        reportError(error, { extra: { step: 'playlist-suggestions-banner', channelId } });
      });
    return () => controller.abort();
  }, [channelId, locale, version]);
  const onJob = useCallback((next: PlaylistSuggestJob) => {
    setJob(next);
    if (!suggestJobActive(next)) {
      if (next.status === 'failed') setProblem(next.error?.message ?? t.scanFailed);
      refresh((v) => v + 1);
    }
  }, [t.scanFailed]);
  const onJobError = useCallback((error: unknown) => reportError(error, { extra: { step: 'playlist-suggestions-banner-job', channelId } }), [channelId]);
  useSuggestJob(locale, channelId, job, onJob, onJobError);

  const find = async () => {
    setStarting(true);
    setProblem(null);
    try {
      setJob(await suggestRequest<PlaylistSuggestJob>(locale, '/scans', { channelId }));
    } catch (error) {
      reportError(error, { shown: true, extra: { step: 'playlist-suggestions-banner-find', channelId } });
      setProblem(error instanceof SuggestApiError ? error.message : t.scanFailed);
    } finally {
      setStarting(false);
    }
  };

  const count = page?.items.length ?? 0;
  const searching = suggestJobActive(job);
  const label = count ? countLabel(count, locale, t) : searching ? t.searching : loaded ? t.bannerNone : t.title;
  const href = `${studioPlaylistsHref(lang, channelId)}/suggested`;
  return (
    <div className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-md)] px-4 py-3 ${NOTICE.info}`} data-testid="suggested-playlists-banner"
      data-state={count ? 'ready' : searching ? 'searching' : 'none'}>
      <span className="inline-flex min-w-0 flex-col gap-0.5">
        <span className="inline-flex min-w-0 items-center gap-2 font-medium">
          {searching
            ? <RefreshCw className="h-4 w-4 flex-none animate-spin motion-reduce:animate-none" aria-hidden="true" />
            : <Sparkles className="h-4 w-4 flex-none" aria-hidden="true" />}
          <span role="status" aria-live="polite">{label}</span>
        </span>
        {!count && !searching && page && !page.lastScannedAt && <span className="text-sm">{t.neverChecked}</span>}
        {problem && <span role="alert" className="text-sm" data-testid="suggested-playlists-banner-problem">{problem}</span>}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        {count > 0 ? (
          <Link href={href} className="b b-secondary b-sm" data-testid="suggested-playlists-review">{t.review}</Link>
        ) : (
          <>
            <button type="button" className="b b-secondary b-sm" disabled={!loaded || starting || searching} onClick={() => void find()} data-testid="suggested-playlists-find">
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {t.find}
            </button>
            <Link href={href} className="b b-ghost b-sm" data-testid="suggested-playlists-open">{t.seeSuggestions}</Link>
          </>
        )}
      </span>
    </div>
  );
}
