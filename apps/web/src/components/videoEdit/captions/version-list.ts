/** How Studio lists a video's caption versions (CaptionVersionsPanel). */
import type { CaptionVersion } from '@al-ummah/shared-types';

/** Good versions a language shows before "Show all" */
export const SHOWN_VERSIONS = 3;

export interface LanguageVersions {
  language: string;
  /** Newest first */
  versions: CaptionVersion[];
  /** The one viewers see */
  published?: CaptionVersion;
}

/** The versions by language: languages viewers have captions in first, then the one with the newest version. */
export function byLanguage(versions: readonly CaptionVersion[]): LanguageVersions[] {
  const groups = new Map<string, CaptionVersion[]>();
  for (const v of versions) groups.set(v.language, [...(groups.get(v.language) ?? []), v]);
  return [...groups]
    .map(([language, own]) => {
      const sorted = [...own].sort((a, b) => b.number - a.number);
      return { language, versions: sorted, published: sorted.find((v) => v.published) };
    })
    .sort((a, b) => Number(!!b.published) - Number(!!a.published) || b.versions[0]!.createdAt.localeCompare(a.versions[0]!.createdAt));
}

/**
 * What a language's list shows until "Show all": the runs at work, the newest three finished versions,
 * the published one however old it is, and the newest failed run unless something newer finished. A
 * failed run never takes the place of a good version.
 */
export function shortList(versions: readonly CaptionVersion[]): CaptionVersion[] {
  const ready = versions.filter((v) => v.state === 'ready');
  const shown = new Set<CaptionVersion>([...versions.filter((v) => v.state === 'in_progress' || v.published), ...ready.slice(0, SHOWN_VERSIONS)]);
  const failed = versions.find((v) => v.state === 'failed');
  if (failed && !(ready[0] && ready[0].number > failed.number)) shown.add(failed);
  return versions.filter((v) => shown.has(v));
}

export type VersionLook = 'in_progress' | 'failed' | 'published' | 'outdated' | 'unpublished';

/** What its label says: a published version edited since is `outdated` until its changes are published. */
export function versionLook(v: Pick<CaptionVersion, 'state' | 'published' | 'version' | 'publishedVersion'>): VersionLook {
  if (v.state !== 'ready') return v.state;
  if (!v.published) return 'unpublished';
  return v.publishedVersion !== undefined && v.publishedVersion < v.version ? 'outdated' : 'published';
}

/** Translations start from what was said, never from another translation. */
export const canTranslateFrom = (v: CaptionVersion): boolean => v.state === 'ready' && v.kind !== 'translate' && v.cues > 0;

