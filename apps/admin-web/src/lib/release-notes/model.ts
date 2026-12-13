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
  jobs: (Omit<JobLog, 'createdAt'> & { id: string; tag: string | null; updated_at: string; logs: JobLog[] })[];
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
