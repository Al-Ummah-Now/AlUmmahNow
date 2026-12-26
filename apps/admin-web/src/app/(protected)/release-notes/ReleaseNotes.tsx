'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from '@/components/AppLink';
import { EditorDialog, PageSave } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { Select } from '@/components/select/Select';
import { LocalTime } from '@/components/LocalTime';
import { ErrorAlert, cardClass, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { formatList } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { checkReleaseNotes, readReleaseNotes, saveReleaseCopy } from '@/lib/api/release-notes';
import { githubReleaseLink, releaseHref, releaseTab, visibleHighlights, type HighlightKind, type IndexedRelease, type ReleaseCopy, type ReleaseNotesPage, type ReleaseTab } from '@/lib/release-notes/model';
import { useUrlState } from '@/hooks/useUrlState';
import { hrefWithParams } from '@/lib/list/page-size';

const tabs: ReleaseTab[] = ['site', 'admin', 'devices'];
const kinds: HighlightKind[] = ['new', 'improved', 'fixed', 'security'];
const languages = ['en', 'ar'] as const;
const statusClasses = { live: 'text-success-fg', 'rolled-back': 'text-danger-fg', superseded: 'text-fg-muted' };
const versionChip = 'inline-block max-w-full break-all rounded-md border border-border bg-surface-2 px-2 py-1 font-mono text-sm font-semibold';
const deviceLabels: Record<string, 'desktop' | 'android' | 'apple' | 'tools'> = {
  AlUmmahNowDesktop: 'desktop', AlUmmahNowAndroid: 'android', AlUmmahNowApple: 'apple', AlUmmahNowTools: 'tools',
  desktop: 'desktop', android: 'android', apple: 'apple', tools: 'tools',
};
const keyOf = ({ repo, tag, product }: IndexedRelease) => `${repo}/${tag}/${product}`;

function TechnicalDetails({ release }: { release: IndexedRelease }) {
  const { t } = useLanguage();
  return (
    <details className="border-t border-border pt-3">
      <summary className="cursor-pointer font-medium">{t('releaseNotes.technical')}</summary>
      <div className="mt-3 space-y-3 break-words text-sm">
        <div className="flex flex-wrap gap-x-4">
          <a className={linkClass} href={githubReleaseLink(release.githubUrl)}>{t('releaseNotes.technicalLabels.github')}</a>
          {release.compareUrl !== release.githubUrl && <a className={linkClass} href={githubReleaseLink(release.compareUrl)}>{t('releaseNotes.technicalLabels.compare')}</a>}
          {release.rollbackUrl && <a className={linkClass} href={githubReleaseLink(release.rollbackUrl)}>{t('releaseNotes.technicalLabels.rollback')}</a>}
        </div>
        {!!release.technical.length && <ul dir="ltr" lang="en" className="list-disc space-y-1 ps-5 text-left">
          {release.technical.map((item) => <li key={item.pr}><a className={linkClass} href={githubReleaseLink(item.url)}>#{item.pr} {item.title}</a> <span className="text-fg-muted">({item.area})</span></li>)}
        </ul>}
        {!!release.migrations.length && <div><h3 className="font-semibold">{t('releaseNotes.technicalLabels.migrations')}</h3>
          <ul dir="ltr" lang="en" className="text-left">{release.migrations.map((migration) => <li key={migration}><code>{migration}</code></li>)}</ul>
        </div>}
        {!!release.deployed.length && <div><h3 className="font-semibold">{t('releaseNotes.technicalLabels.deployed')}</h3>
          <ul dir="ltr" lang="en" className="text-left">{release.deployed.map((item) => <li key={item.worker}><code>{item.worker} {item.version}</code></li>)}</ul>
        </div>}
        {release.historicalBody && <p dir="ltr" lang="en" className="whitespace-pre-line text-left">{release.historicalBody}</p>}
      </div>
    </details>
  );
}

function CopyEditor({ release, onSaved }: {
  release: IndexedRelease; onSaved: (copy: ReleaseCopy) => void;
}) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState<ReleaseCopy>({ summary: release.summary, highlights: release.highlights });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify({ summary: release.summary, highlights: release.highlights });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    try {
      const result = await saveReleaseCopy({ repo: release.repo, tag: release.tag, product: release.product }, draft);
      if (result.ok) onSaved(result.data);
      else setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return <form className="space-y-4" data-unsaved-changes={dirty} onSubmit={submit}>
    <div className="grid gap-3 sm:grid-cols-2">
      {languages.map((lang) => <label key={lang} className="grid gap-1 text-sm">
        {t(`releaseNotes.summary.${lang}`)}
        <textarea required maxLength={2000} lang={lang} dir={lang === 'ar' ? 'rtl' : 'ltr'} rows={3} className={fieldClass}
          value={draft.summary[lang]} onChange={(event) => setDraft({ ...draft, summary: { ...draft.summary, [lang]: event.currentTarget.value } })} />
      </label>)}
    </div>
    {draft.highlights.map((item, index) => (
      <fieldset key={index} className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
        <legend className="px-2 text-sm font-medium">{t('releaseNotes.highlight')}</legend>
        {languages.map((lang) => <label key={lang} className="grid gap-1 text-sm">
          {t(`releaseNotes.highlightText.${lang}`)}
          <input required maxLength={2000} lang={lang} dir={lang === 'ar' ? 'rtl' : 'ltr'} className={fieldClass}
            value={item[lang]} onChange={(event) => setDraft({ ...draft, highlights: draft.highlights.map((entry, i) => i === index ? { ...entry, [lang]: event.currentTarget.value } : entry) })} />
        </label>)}
        <div className="grid gap-1 text-sm">
          <label htmlFor={`release-highlight-kind-${index}`}>{t('releaseNotes.kind')}</label>
          <Select id={`release-highlight-kind-${index}`} value={item.kind} className={fieldClass}
            onChange={(event) => setDraft({ ...draft, highlights: draft.highlights.map((entry, i) => i === index ? { ...entry, kind: event.currentTarget.value as HighlightKind } : entry) })}>
            {kinds.map((kind) => <option key={kind} value={kind}>{t(`releaseNotes.kinds.${kind}`)}</option>)}
          </Select>
        </div>
        <button className={`${linkClass} self-end justify-self-start`} type="button"
          onClick={() => setDraft({ ...draft, highlights: draft.highlights.filter((_, i) => index !== i) })}>{t('releaseNotes.remove')}</button>
      </fieldset>
    ))}
    <button className={linkClass} type="button" onClick={() => setDraft({ ...draft, highlights: [...draft.highlights, { en: '', ar: '', kind: 'improved' }] })}>
      {t('releaseNotes.add')}
    </button>
    <PageSave>
      {failed && <ErrorAlert>{t('releaseNotes.saveFailed')}</ErrorAlert>}
      <button className={primaryButtonClass} disabled={saving || !dirty} type="submit">{t('common.save')}</button>
    </PageSave>
  </form>;
}

const URL_STATE = { q: 'text', platform: 'text' } as const;

export function ReleaseNotes({ canManage }: { canManage: boolean }) {
  const params = useSearchParams();
  const { locale, t } = useLanguage();
  const [tab, setTab] = useState<ReleaseTab>(() => releaseTab(params.get('product')));
  const [, setUrl] = useUrlState(URL_STATE);
  const [term, setTerm] = useState(() => params.get('q') ?? '');
  const query = params.get('q') ?? '';
  const platform = tab === 'devices' ? params.get('platform') ?? '' : '';
  const [page, setPage] = useState<ReleaseNotesPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [check, setCheck] = useState<'idle' | 'sending' | 'queued' | 'failed'>('idle');
  const [editing, setEditing] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const request = useRef(0);
  const focusTag = useRef('');
  const [tag, setTag] = useState('');
  const targetRepo = params.get('repo') ?? '';
  const targetApp = params.get('app') ?? '';
  const jobsPage = params.get('jobsPage') ?? '';
  const jobsHref = (next?: number) => {
    const nextParams = new URLSearchParams(params.toString());
    if (next === undefined) nextParams.delete('jobsPage');
    else nextParams.set('jobsPage', String(next));
    return `/release-notes?${nextParams}#release-index-jobs`;
  };
  const job = params.get('job') ?? '';

  useEffect(() => {
    function syncLocation() {
      const current = new URLSearchParams(window.location.search);
      let hash = '';
      try { hash = decodeURIComponent(window.location.hash.slice(1)); } catch { /* Ignore malformed anchors. */ }
      focusTag.current = hash;
      setTag(hash);
      setTab(releaseTab(current.get('product')));
    }
    syncLocation();
    window.addEventListener('hashchange', syncLocation);
    return () => window.removeEventListener('hashchange', syncLocation);
  }, [params]);

  async function load(offset = 0) {
    const id = ++request.current;
    setLoading(true);
    setFailed(false);
    try {
      const result = await readReleaseNotes({ product: tab, q: query, tag, repo: targetRepo, app: targetApp, job, jobsPage, ...(platform ? { platform } : {}), offset: String(offset) });
      if (id !== request.current) return;
      if (result.ok) {
        setPage((old) => offset && old ? { ...result.data, releases: [...old.releases, ...result.data.releases] } : result.data);
      } else setFailed(true);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
    // Requests are keyed by the visible filters and link target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query, platform, refresh, tag, targetRepo, targetApp, job, jobsPage]);

  useEffect(() => {
    if (loading || !focusTag.current) return;
    const target = document.getElementById(focusTag.current);
    if (target) {
      focusTag.current = '';
      target.scrollIntoView({ block: 'start' });
    }
  }, [loading, page]);

  useEffect(() => {
    if (check !== 'queued') return;
    const timer = window.setTimeout(() => setRefresh((previous) => previous + 1), 2500);
    return () => window.clearTimeout(timer);
  }, [check, refresh, page?.jobs[0]?.state]);

  useEffect(() => {
    if (check !== 'queued' || !page?.jobs[0]) return;
    const latest = page.jobs.find(({ id }) => id === 'scan');
    if (latest?.state === 'failed') setCheck('failed');
    else if (latest?.state === 'succeeded' && !page.jobs.some(({ state }) => ['queued', 'running', 'retrying'].includes(state))) setCheck('idle');
  }, [check, page]);

  async function refreshIndex() {
    setCheck('sending');
    const result = await checkReleaseNotes();
    setCheck(result.ok ? 'queued' : 'failed');
    if (result.ok) setRefresh((current) => current + 1);
  }

  const linked = page?.releases.find((entry) => entry.tag === tag && (!targetRepo || entry.repo === targetRepo) && (!targetApp || entry.product === targetApp));
  const anchored = new Set<string>();
  return <div className="mx-auto grid max-w-5xl gap-5">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-3xl font-bold text-fg">{t('releaseNotes.title')}</h1>
        <p className="mt-1 text-fg-muted">{t('releaseNotes.intro')}</p>
        {canManage && <Link className={`${linkClass} mt-2 inline-block text-sm`} href="/app-config">{t('nav.appConfig')}</Link>}
      </div>
      {canManage && <div className="grid justify-items-start gap-1">
        <button className={primaryButtonClass} disabled={check === 'sending' || check === 'queued'} onClick={() => void refreshIndex()}>{t('releaseNotes.check')}</button>
        {check === 'queued' && <p role="status" className="text-sm text-fg-muted">{t('releaseNotes.queued')}</p>}
        {check === 'failed' && <ErrorAlert>{t('releaseNotes.loadFailed')}</ErrorAlert>}
      </div>}
    </header>
    <HelpCard help="release-notes.filters" className={`${cardClass} grid gap-4`}>
      <nav className="flex flex-wrap gap-2" aria-label={t('releaseNotes.products')}>
        {tabs.map((item) => <button key={item} type="button" aria-pressed={tab === item}
          className={tab === item ? primaryButtonClass : secondaryButtonClass}
          onClick={() => {
            if (tab === item) return;
            setTab(item); setPage(null); setEditing(null);
            window.history.replaceState(null, '', hrefWithParams('/release-notes', '', { product: item, q: query }));
          }}>{t(`releaseNotes.tabs.${item}`)}</button>)}
      </nav>
      <form className={`grid items-end gap-2 ${tab === 'devices' ? 'sm:grid-cols-[minmax(0,1fr)_auto_auto]' : 'sm:grid-cols-[minmax(0,1fr)_auto]'}`} onSubmit={(event) => { event.preventDefault(); setUrl({ q: term }); }}>
        <label className="grid min-w-0 gap-1 text-sm">{t('releaseNotes.search')}
          <input type="search" className={fieldClass} value={term} onChange={(event) => setTerm(event.currentTarget.value)} />
        </label>
        {tab === 'devices' && <div className="grid gap-1 text-sm">
          <label htmlFor="release-platform">{t('releaseNotes.platform')}</label>
          <Select id="release-platform" className={fieldClass} value={platform} onChange={(event) => setUrl({ platform: event.currentTarget.value })}>
            <option value="">{t('releaseNotes.allPlatforms')}</option>
            {page?.platforms.map((name) => <option key={name} value={name}>{t(`releaseNotes.platforms.${name}`)}</option>)}
          </Select>
        </div>}
        <button className={secondaryButtonClass} type="submit">{t('releaseNotes.search')}</button>
      </form>
    </HelpCard>
    {loading && !page && <p role="status" className={cardClass} data-help-exempt="The status message explains that the release list is loading">{t('releaseNotes.loading')}</p>}
    {failed && <ErrorAlert>{t('releaseNotes.loadFailed')}</ErrorAlert>}
    {page?.releases.length === 0 && <p className={cardClass} data-help-exempt="The empty-state message explains why the list is blank">{t('releaseNotes.empty')}</p>}
    {page?.releases.map((release) => {
      const key = keyOf(release);
      const highlights = visibleHighlights(release, locale);
      const anchor = (!linked || linked.tag !== release.tag ? !anchored.has(release.tag) : keyOf(linked) === key) ? release.tag : undefined;
      if (anchor) anchored.add(anchor);
      return <HelpCard as="article" help="release-notes.release" key={key} id={anchor} className={`${cardClass} grid scroll-mt-24 gap-4`}>
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1">
            <Link href={releaseHref(release)} className={`${linkClass} w-fit text-xl font-semibold`}><bdi dir="ltr" className={versionChip}>{release.tag}</bdi></Link>
            <LocalTime value={release.publishedAt} withTime className="text-sm text-fg-muted" />
            {release.repo !== 'AlUmmahNow' && <p className="text-sm text-fg-muted">
              <span className="block font-semibold">{t(`releaseNotes.deviceProducts.${deviceLabels[release.product] ?? deviceLabels[release.repo] ?? 'other'}`)}</span>
              {!!release.platforms?.length && <span>{formatList(locale, release.platforms.map((name) => t(`releaseNotes.platforms.${name}`)))}</span>}
            </p>}
          </div>
          <Tip help="release-notes.status"><span className={`rounded-full border border-border px-3 py-1 text-sm font-semibold ${statusClasses[release.status]}`}>{t(`releaseNotes.status.${release.status}`)}</span></Tip>
        </header>
        <p className="whitespace-pre-line text-fg">{release.summary[locale]}</p>
        {!!highlights.length && <ul className="list-disc space-y-1 ps-5 text-fg-muted">
          {highlights.map((item, index) => <li key={index}>{item[locale]}</li>)}
        </ul>}
        {release.rollbackReason && <div className="grid gap-1 border-s-2 border-border ps-3 text-sm">
          <span className="font-semibold">{t('releaseNotes.rollbackReason')}</span>
          <p className="break-words text-left" lang="en" dir="ltr">{release.rollbackReason}</p>
        </div>}
        <TechnicalDetails release={release} />
        {canManage && <button className={`${linkClass} justify-self-start text-sm`} type="button" onClick={() => setEditing(key)}>{t('releaseNotes.edit')}</button>}
        {canManage && editing === key && <EditorDialog title={<>{t('releaseNotes.edit')} <bdi dir="ltr">{release.tag}</bdi></>} testId="release-copy" wide onClose={() => setEditing(null)}>
          <CopyEditor key={key} release={release} onSaved={(copy) => {
            setPage((old) => old && { ...old, releases: old.releases.map((item) => keyOf(item) === key ? { ...item, ...copy } : item) });
            setEditing(null);
          }} />
        </EditorDialog>}
      </HelpCard>;
    })}
    {page?.next !== null && page?.next !== undefined && <button className={`${secondaryButtonClass} justify-self-start`} disabled={loading}
      onClick={() => void load(page.next!)}>{t('releaseNotes.more')}</button>}
    {canManage && page && <HelpCard id="release-index-jobs" help="release-notes.jobs" className={cardClass}><details open={job || jobsPage ? true : undefined}>
      <summary className="cursor-pointer font-semibold">{t('releaseNotes.jobs')}</summary>
      <ul className="mt-3 divide-y divide-border">
        {page.jobs.map((entry) => <li key={entry.id} className="py-2">
          <details open={job === entry.id ? true : undefined}>
            <summary className="cursor-pointer">
              <span>{entry.product === 'scan' ? t('releaseNotes.scan') : t(`releaseNotes.jobProduct.${entry.product}`)}</span>
              {entry.tag && <bdi dir="ltr" className={`${versionChip} ms-2`} data-help-exempt="The version is part of the indexing job disclosure label">{entry.tag}</bdi>}
              <span className="ms-2 text-sm text-fg-muted">{t(`releaseNotes.jobStates.${entry.state}`)}</span>
            </summary>
            <p className="mt-2 text-sm text-fg-muted">{t('releaseNotes.attempts', { count: formatNumber(entry.attempt, locale) })}</p>
            {(entry.state === 'failed' || entry.state === 'retrying') && <p className="mt-1 text-sm">
              {t(`releaseNotes.failure.${entry.failureKind}`)}{' '}
              {t(entry.state === 'failed' || !entry.nextRetryAt ? 'releaseNotes.failedReason' : 'releaseNotes.retryingReason')}
            </p>}
            {entry.nextRetryAt && <p className="mt-1 flex flex-wrap gap-2 text-sm"><span>{t('releaseNotes.nextRetry')}</span><LocalTime value={entry.nextRetryAt} withTime /></p>}
            {!!entry.logs.length && <details className="mt-2">
              <summary className="cursor-pointer text-sm">{t('releaseNotes.logs')}</summary>
              <ol className="mt-2 space-y-1 text-sm text-fg-muted">
                {entry.logs.map((log, index) => <li key={index}>
                  <LocalTime value={log.createdAt} withTime /> <span className="ms-2">{t(`releaseNotes.jobStates.${log.state}`)} ({formatNumber(log.attempt, locale)})</span>
                  {log.reason && <p className="break-words text-left" lang="en" dir="ltr">{log.reason}</p>}
                </li>)}
              </ol>
            </details>}
          </details>
        </li>)}
      </ul>
      {!page.jobs.length && <p className="mt-3 text-fg-muted">{t('releaseNotes.noJobs')}</p>}
      <div className="mt-3 flex flex-wrap gap-4">
        {!jobsPage && page.jobCount > page.jobs.length && <Link className={linkClass} href={jobsHref(0)}>{t('releaseNotes.showAllJobs', { count: formatNumber(page.jobCount, locale) })}</Link>}
        {jobsPage && <>
          <Link className={linkClass} href={jobsHref()}>{t('releaseNotes.recentJobs')}</Link>
          {Number(jobsPage) > 0 && <Link className={linkClass} href={jobsHref(Math.max(0, Number(jobsPage) - 25))}>{t('releaseNotes.previousJobs')}</Link>}
          {page.nextJobs !== null && <Link className={linkClass} href={jobsHref(page.nextJobs)}>{t('releaseNotes.moreJobs')}</Link>}
        </>}
        <Link className={linkClass} href="/errors">{t('nav.errors')}</Link>
      </div>
    </details></HelpCard>}
  </div>;
}
