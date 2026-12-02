/**
 * Public app download index & per-app/platform visibility store in APP_CONFIG KV.
 * Reads only published, non-private, non-quarantined release entries, filtered by admin visibility.
 */
import {
  DOWNLOADS_VISIBILITY_KV_KEY,
  DownloadsVisibilitySchema,
  PUBLIC_DOWNLOAD_APPS,
  PUBLIC_DOWNLOAD_PLATFORMS,
  isDownloadArtifactOsSigned,
  isDownloadTargetVisible,
  isPublicDownloadApp,
  isPublicDownloadPlatform,
  pickDownloadArtifacts,
  resolveDownloadChannel,
  type DownloadsVisibility,
  type PublicDownloadFile,
  type PublicDownloadsResponse,
} from '@al-ummah/shared-types';
import type { ReleasesDocument } from './releases';

export async function readDownloadsVisibility(kv?: KVNamespace): Promise<DownloadsVisibility> {
  if (!kv) return {};
  try {
    const raw = await kv.get(DOWNLOADS_VISIBILITY_KV_KEY, { type: 'json' });
    const parsed = DownloadsVisibilitySchema.safeParse(raw);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export async function writeDownloadsVisibility(kv: KVNamespace, value: unknown): Promise<DownloadsVisibility> {
  const parsed = DownloadsVisibilitySchema.parse(value);
  // Keep only true flags so unset/hidden entries stay absent and concise
  const clean: DownloadsVisibility = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (v === true) clean[k] = true;
  }
  await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify(clean));
  return clean;
}

const APP_ORDER = PUBLIC_DOWNLOAD_APPS as readonly string[];
const PLATFORM_ORDER = PUBLIC_DOWNLOAD_PLATFORMS as readonly string[];

export function buildPublicDownloads(
  releases: ReleasesDocument,
  visibility: DownloadsVisibility,
): PublicDownloadsResponse {
  const quarantined = new Set(releases.quarantined.map((q) => `${q.repo}:${q.tag}`));
  const files: PublicDownloadFile[] = [];

  for (const entry of Object.values(releases.entries)) {
    if (!entry || entry.private) continue;
    if (!isPublicDownloadApp(entry.app) || !isPublicDownloadPlatform(entry.platform)) continue;
    if (quarantined.has(`${entry.repo}:${entry.tag}`)) continue;
    if (!isDownloadTargetVisible(visibility, entry.app, entry.platform)) continue;

    const matchingArtifacts = entry.artifacts.filter(
      (a) => a.app === entry.app && a.platform === entry.platform,
    );
    const picked = pickDownloadArtifacts(matchingArtifacts);
    if (picked.length === 0) continue;

    const ch = resolveDownloadChannel(entry.channel, entry.version, entry.prerelease);
    for (const artifact of picked) {
      files.push({
        app: entry.app,
        platform: entry.platform,
        arch: artifact.arch ?? 'universal',
        version: entry.version,
        date: entry.publishedAt,
        size: artifact.size,
        kind: artifact.kind,
        sha256: artifact.sha256,
        url: artifact.url,
        channel: ch.channel,
        prerelease: ch.prerelease,
        osSigned: isDownloadArtifactOsSigned(artifact.platform, artifact.osSigned),
      });
    }
  }

  files.sort((a, b) => {
    const appDiff = APP_ORDER.indexOf(a.app) - APP_ORDER.indexOf(b.app);
    if (appDiff !== 0) return appDiff;
    const platDiff = PLATFORM_ORDER.indexOf(a.platform) - PLATFORM_ORDER.indexOf(b.platform);
    if (platDiff !== 0) return platDiff;
    if (a.channel !== b.channel) return a.channel === 'stable' ? -1 : 1;
    const archDiff = a.arch.localeCompare(b.arch);
    if (archDiff !== 0) return archDiff;
    return a.kind.localeCompare(b.kind);
  });

  return {
    files,
    updatedAt: releases.updatedAt ?? null,
  };
}
