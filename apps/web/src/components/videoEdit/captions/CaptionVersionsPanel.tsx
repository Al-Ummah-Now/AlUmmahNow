'use client';

/**
 * A video's captions in Studio (AUN-CAPTIONS, caption versions): per language what viewers see now and
 * every version there is, each with its own actions; Transcribe on request with the caption minutes;
 * and, while the video review's automatic transcript is available, the offer to use it (#1296). A run
 * at work shows as its version in progress, a failed one with its reason; neither touches the others.
 * Transcribe shows only while it is on for the channel, and Translate only while caption translation is
 * (GET /api/me/features `captionsTranscribe`, `captionsTranslate`): off, they are not there at all.
 */
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AudioLines, ChevronDown, Loader2, Star } from 'lucide-react';
import { fillTemplate, type CaptionVersion } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { refreshFeatures, useFeatures } from '@/hooks/useFeatures';
import { useLanguage } from '@/hooks/useLanguage';
import { bulkTranscribeText } from '@/lib/bulk-transcribe-text';
import { reportError } from '@/lib/errors/reporter';
import { copyText } from '@/lib/share/copy';
import { setDefaultSubtitle } from '@/lib/api/subtitles';
import { SUPPORTED_LANGUAGES, type SubtitleTrack } from '@/lib/api/subtitles-types';
import {
  deleteCaptionVersion,
  getCaptionMinutes,
  getReviewTranscript,
  listCaptionJobs,
  listCaptionVersions,
  publishCaptionVersion,
  unpublishCaptionVersion,
  type CaptionJobView,
} from '@/lib/api/caption-versions-client';
import CaptionTranscribe from './CaptionTranscribe';
import CaptionTranslate from './CaptionTranslate';
import CaptionVersionEditor from './CaptionVersionEditor';
import CaptionVersionRow from './CaptionVersionRow';
import { downloadCaptionFile, type CaptionDownloadFormat, type CaptionDownloadSource } from './caption-download';
import type { CaptionMinutes } from './caption-minutes';
import { useCaptionRuns } from './useCaptionRuns';
import { byLanguage, canTranslateFrom, shortList } from './version-list';

/** How often it looks again while a run is at work */
const POLL_MS = 8000;

export interface CaptionVersionsPanelProps {
  videoId: string;
  /** The video's channel: Transcribe and Translate follow its owner's plan and the caller's role */
  channelId: string;
  videoUrl?: string;
  posterUrl?: string;
  /** The tracks viewers get (which language is the default one) */
  tracks: SubtitleTrack[];
  /** What viewers get changed: the tracks are read again */
  onTracksChanged: () => void | Promise<void>;
  /** Bumped by the parent to read the versions again (a file was uploaded, an import decided) */
  refreshKey?: number;
  /** The video's language when it is one language: Transcribe's first choice */
  spokenLanguage?: string;
  /** Shown when the video has no versions */
  empty: React.ReactNode;
}

export default function CaptionVersionsPanel({ videoId, channelId, videoUrl, posterUrl, tracks, onTracksChanged, refreshKey = 0, spokenLanguage, empty }: CaptionVersionsPanelProps) {
  const { t, lang } = useLanguage();
  const tc = t.captions;
  const tv = tc.versions;
  const { confirm, dialog } = useConfirm();
  const [versions, setVersions] = useState<CaptionVersion[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [jobs, setJobs] = useState<CaptionJobView[]>([]);
  const [minutes, setMinutes] = useState<CaptionMinutes | null>(null);
  const [transcript, setTranscript] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** The language whose card shows the notice: where the press was, else above the list */
  const [place, setPlace] = useState<string | null>(null);
  /** `<action>:<version id>` or `default:<language>` at work */
  const [acting, setActing] = useState<string | null>(null);
  const [editing, setEditing] = useState<CaptionVersion | null>(null);
  const [translating, setTranslating] = useState<string | null>(null);
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(new Set());
  const [claimLang, setClaimLang] = useState(spokenLanguage && SUPPORTED_LANGUAGES.some((l) => l.code === spokenLanguage) ? spokenLanguage : 'ar');
  const claimLangId = useId();
  /** Runs seen at work, so the one that finishes says its version is ready */
  const running = useRef(new Set<string>());
  const { features } = useFeatures(channelId);
  const featureOff = useCallback(() => void refreshFeatures(channelId), [channelId]);
  /** Minutes for Transcribe / Translate, only while each is on (off: not rendered at all) */
  const transcribeMinutes = features.captionsTranscribe ? minutes : null;
  const translateMinutes = features.captionsTranslate ? minutes : null;

  const label = (code: string) => {
    const l = SUPPORTED_LANGUAGES.find((x) => x.code === code);
    return l ? (lang === 'ar' ? l.nameAr : l.name) : code;
  };
  const say = (template: string, v: Pick<CaptionVersion, 'number' | 'language'>) => fillTemplate(lang, template, { number: v.number, language: label(v.language) });

  const load = useCallback(async () => {
    const [list, jobsRes, minutesRes, review] = await Promise.all([listCaptionVersions(videoId), listCaptionJobs(videoId), getCaptionMinutes(videoId), getReviewTranscript(videoId)]);
    // Without jobs, minutes or the transcript (no access to them) the versions still work
    if (jobsRes.ok) setJobs(jobsRes.data.jobs);
    setMinutes(minutesRes.ok ? minutesRes.data : null);
    setTranscript(review.ok && !!review.data.transcriptAvailable);
    if (!list.ok) {
      setFailed(true);
      return;
    }
    setFailed(false);
    setVersions(list.data.versions);
    const finished = list.data.versions.find((v) => v.state === 'ready' && running.current.has(v.id));
    running.current = new Set(list.data.versions.filter((v) => v.state === 'in_progress').map((v) => v.id));
    if (finished) {
      setPlace(finished.language);
      setNotice(fillTemplate(lang, tv.ready, { number: finished.number, language: label(finished.language) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the texts follow `lang`
  }, [videoId, lang]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const atWork = !!versions?.some((v) => v.state === 'in_progress');
  useEffect(() => {
    if (!atWork) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [atWork, load]);

  const runs = useCaptionRuns({
    videoId,
    lang,
    t: tc,
    minutes,
    onUsage: (usage) => setMinutes((m) => (m ? { ...m, usage } : m)),
    confirm,
    label,
    reload: load,
    onFeatureOff: featureOff,
    onTranscriptGone: () => setTranscript(false),
    say: setNotice,
  });
  const busy = !!acting || !!runs.busy;

  /** One change to one version; what it answers is shown, and the list is read again either way. */
  const act = async (action: string, v: CaptionVersion, run: () => Promise<{ ok: true; text: string | null } | { ok: false; status: number; error: string; text: string }>) => {
    setActing(`${action}:${v.id}`);
    setPlace(v.language);
    setNotice(null);
    const res = await run();
    setNotice(res.text);
    if (!res.ok && (res.status === 0 || res.status >= 500)) reportError(new Error(`caption version ${action} failed: ${res.error}`), { shown: true, status: res.status, extra: { videoId, versionId: v.id } });
    await load();
    setActing(null);
  };

  const publish = (v: CaptionVersion) =>
    act('publish', v, async () => {
      const res = await publishCaptionVersion(videoId, v.id, v.version);
      if (!res.ok) return { ...res, text: res.error === 'draft_conflict' ? tc.conflict : tc.publishFailed };
      await onTracksChanged();
      return { ok: true, text: say(tv.published, v) };
    });

  const unpublish = (v: CaptionVersion) =>
    act('unpublish', v, async () => {
      const res = await unpublishCaptionVersion(videoId, v.id);
      if (!res.ok) return { ...res, text: tv.actionFailed };
      await onTracksChanged();
      return { ok: true, text: say(tv.unpublished, v) };
    });

  const remove = async (v: CaptionVersion) => {
    const yes = await confirm({ title: say(tv.deleteTitle, v), description: say(tv.deleteBody, v), confirmLabel: tv.delete, danger: true });
    if (!yes) return;
    await act('delete', v, async () => {
      const res = await deleteCaptionVersion(videoId, v.id);
      // 404: deleted elsewhere (another tab or team member); the list read again shows that
      if (!res.ok && res.status !== 404) return { ...res, text: res.error === 'version_published' ? tv.deletePublished : tv.actionFailed };
      return { ok: true, text: null };
    });
  };

  const download = (v: CaptionVersion, format: CaptionDownloadFormat) =>
    act('download', v, async () => {
      const res = await downloadCaptionFile({ videoId, language: v.language, format, source: v.id as CaptionDownloadSource });
      if (res.ok === false) return { ok: false, status: res.status, error: 'download', text: tc.download.failed };
      return { ok: true, text: null };
    });

  const makeDefault = async (track: SubtitleTrack) => {
    setActing(`default:${track.language}`);
    setPlace(track.language);
    setNotice(null);
    const res = await setDefaultSubtitle(videoId, track.language, track.source, { channelId }).catch(() => null);
    if (!res?.success) {
      setNotice(tv.actionFailed);
      reportError(new Error(`caption default failed: ${res?.error?.message ?? 'network'}`), { shown: true, extra: { videoId, language: track.language } });
    }
    await onTracksChanged();
    setActing(null);
  };

  /** From a version's row: what it says shows in that language's card. */
  const here = (language: string, run: () => unknown) => () => {
    setPlace(language);
    void run();
  };

  /** Starts a failed run again as a new version; none when nothing could start it. */
  const retry = (v: CaptionVersion): (() => void) | undefined => {
    if (v.kind === 'transcribe') return transcribeMinutes ? here(v.language, () => runs.transcribe(v.language)) : undefined;
    if (v.kind === 'review') return transcript ? here(v.language, () => runs.useTranscript(v.language)) : undefined;
    if (v.kind !== 'translate' || !translateMinutes || !v.sourceLanguage) return undefined;
    const source = versions?.find((x) => x.id === v.sourceVersionId && canTranslateFrom(x));
    if (!source && !versions?.some((x) => x.language === v.sourceLanguage && canTranslateFrom(x))) return undefined;
    const from = { language: v.sourceLanguage, ...(source ? { versionId: source.id } : {}) };
    return here(v.language, () => runs.translate(from, [v.language]));
  };

  if (!versions && !failed)
    return (
      <div className="flex items-center justify-center p-8" data-testid="caption-versions-loading">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden />
      </div>
    );

  const said = notice && (
    <p role="status" data-testid="caption-versions-notice" className="text-sm text-foreground">
      {notice}
    </p>
  );
  const placed = !failed && !!place && !!versions?.some((v) => v.language === place);

  return (
    <section aria-label={tv.title} data-testid="caption-versions" className="space-y-4">
      {transcribeMinutes && <CaptionTranscribe spokenLanguage={spokenLanguage} minutes={transcribeMinutes} runs={{ ...runs, transcribe: (language) => (setPlace(null), runs.transcribe(language)) }} t={tc} lang={lang} />}
      {transcribeMinutes && (
        <Link href={`/${lang}/studio/${encodeURIComponent(channelId)}/content/videos?transcribe=1`} data-testid="caption-transcribe-missing" className="inline-flex min-h-11 items-center text-sm font-medium text-brand-ink underline-offset-4 hover:underline">
          {bulkTranscribeText(lang).channelLink}
        </Link>
      )}

      {transcript && (
        <div data-testid="caption-claim" className="space-y-3 rounded-xl border border-dashed border-brand-edge bg-brand-soft p-4">
          <div className="flex items-start gap-3">
            <AudioLines className="mt-0.5 h-5 w-5 shrink-0 text-brand-ink" aria-hidden />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">{tc.claim.title}</p>
              <p className="text-xs text-muted-foreground">{tc.claim.body}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={claimLangId} className="text-xs font-medium text-foreground">
                {tc.claim.languageLabel}
              </label>
              <select id={claimLangId} value={claimLang} onChange={(e) => setClaimLang(e.target.value)} className="h-10 rounded-md border border-border bg-background px-2 text-sm text-foreground">
                {SUPPORTED_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {lang === 'ar' ? l.nameAr : l.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              data-testid="caption-claim-action"
              onClick={() => {
                setPlace(null);
                void runs.useTranscript(claimLang);
              }}
              disabled={busy}
              className="inline-flex h-10 items-center gap-1.5 rounded-md bg-brand px-4 text-sm font-medium text-on-brand hover:bg-brand-hover aun-disabled-primary"
            >
              {runs.busy?.startsWith('claim-') && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {tc.claim.action}
            </button>
          </div>
        </div>
      )}

      {!placed && said}

      {failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-[var(--fanous-color-error-text)]">{tc.loadFailed}</p>
          <button type="button" onClick={() => void load()} className="inline-flex h-10 items-center rounded-md border border-border bg-background px-3 text-sm text-foreground hover:bg-muted">
            {tc.editor.retry}
          </button>
        </div>
      ) : versions!.length === 0 ? (
        empty
      ) : (
        <>
          <div>
            <h4 className="text-base font-semibold text-foreground">{tv.title}</h4>
            <p className="text-xs text-muted-foreground [text-wrap:balance]">{tv.hint}</p>
          </div>
          {byLanguage(versions!).map(({ language, versions: own, published }) => {
            const track = published && tracks.find((x) => x.language === language);
            const short = shortList(own);
            const listed = showAll.has(language) ? own : short;
            return (
              <article key={language} aria-label={label(language)} data-testid="caption-language" data-language={language} data-default={track?.isDefault ? 'true' : 'false'} className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/40 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-base font-semibold text-foreground">{label(language)}</h4>
                      {track?.isDefault && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand-ink">
                          <Star className="h-3 w-3 fill-current" aria-hidden />
                          {t.subtitle?.default}
                        </span>
                      )}
                    </div>
                    <p data-testid="caption-language-seen" className="text-xs text-muted-foreground">
                      {published ? say(tv.seen, published) : tv.seenNone}
                    </p>
                    {!!track?.longCuesSplit && <p className="text-xs text-muted-foreground">{fillTemplate(lang, t.subtitle.longCuesSplit, { count: track.longCuesSplit })}</p>}
                  </div>
                  {track && !track.isDefault && (
                    <button
                      type="button"
                      data-testid="caption-language-default"
                      aria-label={fillTemplate(lang, tv.named, { action: tv.makeDefault, name: label(language) })}
                      onClick={() => void makeDefault(track)}
                      disabled={busy}
                      className="inline-flex h-10 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-sm text-foreground hover:bg-muted aun-disabled-secondary"
                    >
                      {acting === `default:${language}` ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Star className="h-4 w-4" aria-hidden />}
                      {tv.makeDefault}
                    </button>
                  )}
                </header>
                {place === language && said && <div className="border-b border-border px-4 py-2">{said}</div>}
                <ul className="divide-y divide-border">
                  {listed.map((v) => {
                    const job = jobs.find((j) => j.id === v.jobId || j.versionId === v.id);
                    return (
                      <CaptionVersionRow
                        key={v.id}
                        version={v}
                        job={job}
                        t={tc}
                        lang={lang}
                        label={label}
                        busy={busy}
                        working={acting?.endsWith(`:${v.id}`) ? acting.slice(0, acting.indexOf(':')) : job && runs.busy === `cancel-${job.id}` ? 'cancel' : null}
                        translating={translating === v.id}
                        onOpen={() => setEditing(v)}
                        onPublish={() => void publish(v)}
                        onUnpublish={() => void unpublish(v)}
                        onTranslate={translateMinutes ? here(language, () => setTranslating((cur) => (cur === v.id ? null : v.id))) : undefined}
                        onDownload={(format) => void download(v, format)}
                        onCopyId={here(language, async () => setNotice((await copyText(v.id)) ? tv.copied : tv.copyFailed))}
                        onDelete={() => void remove(v)}
                        onCancel={job ? here(language, () => runs.cancel(job)) : undefined}
                        onRetry={retry(v)}
                      >
                        {translating === v.id && translateMinutes && (
                          <CaptionTranslate source={v} minutes={translateMinutes} runs={runs} t={tc} lang={lang} label={label} onClose={() => setTranslating(null)} />
                        )}
                      </CaptionVersionRow>
                    );
                  })}
                </ul>
                {short.length < own.length && (
                  <button
                    type="button"
                    data-testid="caption-language-all"
                    aria-expanded={showAll.has(language)}
                    onClick={() =>
                      setShowAll((cur) => {
                        const next = new Set(cur);
                        if (!next.delete(language)) next.add(language);
                        return next;
                      })
                    }
                    className="group flex min-h-11 w-full items-center justify-center gap-1.5 border-t border-border px-4 text-sm font-medium text-brand-ink hover:bg-muted"
                  >
                    {showAll.has(language) ? tv.showFewer : fillTemplate(lang, tv.showAll, { count: own.length })}
                    <ChevronDown className="h-4 w-4 transition-transform group-aria-expanded:rotate-180" aria-hidden />
                  </button>
                )}
              </article>
            );
          })}
        </>
      )}

      {editing && (
        <CaptionVersionEditor
          videoId={videoId}
          version={versions?.find((v) => v.id === editing.id) ?? editing}
          languageLabel={label(editing.language)}
          videoUrl={videoUrl}
          posterUrl={posterUrl}
          open
          onClose={() => {
            setEditing(null);
            void load();
          }}
          onChanged={(changed) => {
            setVersions((list) => list?.map((v) => (v.id === changed.id ? changed : changed.published && v.language === changed.language ? { ...v, published: false } : v)) ?? null);
            if (changed.published && changed.publishedVersion === changed.version) void onTracksChanged();
          }}
        />
      )}
      {dialog}
    </section>
  );
}
