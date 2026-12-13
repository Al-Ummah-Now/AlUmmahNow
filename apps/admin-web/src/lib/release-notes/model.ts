import type { AppConfigPlatform } from '@al-ummah/shared-types';

export type ReleaseTab = 'site' | 'admin' | 'devices';
export type Bilingual = { en: string; ar: string };
export type HighlightKind = 'new' | 'improved' | 'fixed' | 'security';
export interface ReleaseCopy {
  summary: Bilingual;
  highlights: (Bilingual & { kind: HighlightKind })[];
}
export interface IndexedRelease extends ReleaseCopy {
  repo: string;
  tag: string;
  product: string;
  publishedAt: string;
  status: 'live' | 'rolled-back' | 'superseded';
  githubUrl: string;
  compareUrl: string;
  rollbackUrl?: string;
  rollbackReason?: string;
  historicalBody?: string;
  platforms?: AppConfigPlatform[];
  technical: { pr: number; title: string; url: string; area: string }[];
  migrations: string[];
  deployed: { app: string; worker: string; version: string }[];
}
export type JobState = 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed';
interface JobLog { state: JobState; reason: string | null; attempt: number; createdAt: string }
export interface ReleaseNotesPage {
  releases: IndexedRelease[];
  platforms: AppConfigPlatform[];
  next: number | null;
  jobCount: number;
  nextJobs: number | null;
  jobs: (Omit<JobLog, 'createdAt' | 'reason'> & { id: string; tag: string | null; product: 'site-admin' | 'devices' | 'scan' | 'android' | 'apple' | 'desktop' | 'tools'; failureKind: 'unknown' | 'rateLimit' | 'upstream' | 'invalidNotes' | 'queue'; nextRetryAt: string | null; logs: JobLog[] })[];
}

export function releaseTab(value?: string | null): ReleaseTab {
  return value === 'admin' || value === 'devices' ? value : 'site';
}

export function releaseHref(entry: Pick<IndexedRelease, 'repo' | 'tag' | 'product'>) {
  const query = new URLSearchParams({ product: entry.repo === 'AlUmmahNow' ? entry.product : 'devices', repo: entry.repo, app: entry.product });
  return `/release-notes?${query}#${encodeURIComponent(entry.tag)}`;
}

export function githubReleaseLink(url: string) {
  return /^https:\/\/github\.com\/Al-Ummah-Now\//i.test(url) ? url : undefined;
}

const sameText = (a: string, b: string) => {
  const norm = (text: string) => text.normalize('NFC').replace(/[\s.۔!؟?]+$/u, '').replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
};

/**
 * The highlights worth listing under the summary in one language: a highlight that only repeats the summary, or
 * an earlier highlight, adds nothing and is left out.
 */
export function visibleHighlights(release: ReleaseCopy, locale: keyof Bilingual): ReleaseCopy['highlights'] {
  const seen: string[] = [release.summary[locale]];
  return release.highlights.filter((item) => {
    if (!item[locale].trim() || seen.some((text) => sameText(text, item[locale]))) return false;
    seen.push(item[locale]);
    return true;
  });
}
