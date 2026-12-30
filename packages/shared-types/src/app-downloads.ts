/**
 * Public app download catalogue types and pure selection rules (owner decisions 2026-12-02):
 * - Per-app, per-platform public visibility stored in APP_CONFIG KV (`downloads-visibility`)
 * - Picks downloadable installer artifacts per platform (`msi`/`zip` Windows, `deb`/`flatpak` Linux,
 *   `dmg`/`zip` Mac, `apk` Android)
 * - Release channel (`preview` / `beta` / `stable`) derives ONLY from the real release channel or
 *   version pre-release suffix, NEVER from code-signing state ("NOT SIGNED DOESNT MEAN PREVIEW")
 */
import './zod-setup.ts';
import * as z from 'zod';
import { APP_CONFIG_PLATFORMS, type AppConfigApp, type AppConfigPlatform } from './app-config.ts';
import { APP_RELEASE_ARTIFACT_KINDS, APP_UPDATE_CHANNELS, type AppReleaseArtifact, type AppReleaseArtifactKind, type AppUpdateChannel } from './app-updates.ts';

/** Apps that can be offered on the public downloads pages (excludes staff-only `admin`). */
export const PUBLIC_DOWNLOAD_APPS = ['viewer', 'studio', 'tools'] as const;
export type PublicDownloadApp = (typeof PUBLIC_DOWNLOAD_APPS)[number];

/** Native/device platforms that may be toggled visible for public downloads (excludes `web`). */
export const PUBLIC_DOWNLOAD_PLATFORMS = APP_CONFIG_PLATFORMS.filter((p): p is Exclude<AppConfigPlatform, 'web'> => p !== 'web');
export type PublicDownloadPlatform = (typeof PUBLIC_DOWNLOAD_PLATFORMS)[number];

export const DOWNLOAD_DESKTOP_PLATFORMS = ['windows', 'macos', 'linux'] as const;
export const DOWNLOAD_MOBILE_PLATFORMS = ['android', 'ios', 'ipados'] as const;

export const DOWNLOADS_VISIBILITY_KV_KEY = 'downloads-visibility';

export const DOWNLOADS_VISIBILITY_KEY_PATTERN = new RegExp(
  `^(?:${PUBLIC_DOWNLOAD_APPS.join('|')})/(?:${PUBLIC_DOWNLOAD_PLATFORMS.join('|')})$`,
);
export const DownloadsVisibilitySchema = z.record(z.string().regex(DOWNLOADS_VISIBILITY_KEY_PATTERN), z.boolean());
export type DownloadsVisibility = z.infer<typeof DownloadsVisibilitySchema>;

export function isPublicDownloadApp(app: unknown): app is PublicDownloadApp {
  return (PUBLIC_DOWNLOAD_APPS as readonly unknown[]).includes(app);
}

export function isPublicDownloadPlatform(platform: unknown): platform is PublicDownloadPlatform {
  return (PUBLIC_DOWNLOAD_PLATFORMS as readonly unknown[]).includes(platform);
}

export function downloadsVisibilityKey(app: PublicDownloadApp, platform: PublicDownloadPlatform): string {
  return `${app}/${platform}`;
}

export function isDownloadTargetVisible(
  visibility: DownloadsVisibility | null | undefined,
  app: AppConfigApp,
  platform: AppConfigPlatform,
): boolean {
  if (!isPublicDownloadApp(app) || !isPublicDownloadPlatform(platform)) return false;
  return visibility?.[downloadsVisibilityKey(app, platform)] === true;
}

/**
 * Primary downloadable installer artifact kinds per platform, in display preference order.
 * Excludes updater-internal packages (`velopack-full`, `velopack-delta`, `sparkle-zip`).
 */
export const DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM: Readonly<Partial<Record<PublicDownloadPlatform, readonly AppReleaseArtifactKind[]>>> = {
  windows: ['msi', 'zip'],
  linux: ['deb', 'flatpak'],
  macos: ['dmg', 'zip'],
  android: ['apk'],
  androidtv: ['apk'],
  firetv: ['apk'],
};

const PLATFORM_DISPLAY_ORDER = Object.keys(DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM);
const ARCH_ORDER: Readonly<Record<string, number>> = { arm64: 0, x64: 1, universal: 2 };

export function pickDownloadArtifacts(artifacts: readonly AppReleaseArtifact[]): AppReleaseArtifact[] {
  const picked = artifacts.filter((artifact) => {
    if (!isPublicDownloadPlatform(artifact.platform)) return false;
    const allowed = DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM[artifact.platform];
    return Boolean(allowed?.includes(artifact.kind));
  });
  return picked.slice().sort((a, b) => {
    const pDiff = PLATFORM_DISPLAY_ORDER.indexOf(a.platform) - PLATFORM_DISPLAY_ORDER.indexOf(b.platform);
    if (pDiff !== 0) return pDiff;
    const allowedA = DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM[a.platform as PublicDownloadPlatform] ?? [];
    const allowedB = DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM[b.platform as PublicDownloadPlatform] ?? [];
    const kindDiff = allowedA.indexOf(a.kind) - allowedB.indexOf(b.kind);
    if (kindDiff !== 0) return kindDiff;
    return (ARCH_ORDER[a.arch ?? 'universal'] ?? 9) - (ARCH_ORDER[b.arch ?? 'universal'] ?? 9);
  });
}

const PRERELEASE_SUFFIX_RE = /^\d+\.\d+\.\d+(?:\.\d+)?-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)(?:\+[0-9A-Za-z.-]+)?$/;

export type DownloadChannelLabel = 'stable' | 'preview' | 'beta';

/**
 * Real release channel badge derived ONLY from the GitHub pre-release / release channel or
 * version pre-release tag — never from code-signing status ("NOT SIGNED DOESNT MEAN PREVIEW").
 */
export function resolveDownloadChannel(
  channel: AppUpdateChannel,
  version: string,
  releasePrerelease?: boolean,
): {
  channel: AppUpdateChannel;
  prerelease: boolean;
  labelKey: DownloadChannelLabel;
} {
  const match = PRERELEASE_SUFFIX_RE.exec(version.trim());
  const suffix = match?.[1]?.toLowerCase() ?? '';
  const hasPreviewSuffix = /(?:^|\.)preview(?:\.|$)/.test(suffix);
  const prerelease = Boolean(releasePrerelease) || channel === 'beta' || Boolean(suffix);
  let labelKey: DownloadChannelLabel = 'stable';
  if (hasPreviewSuffix) {
    labelKey = 'preview';
  } else if (channel === 'beta' || suffix) {
    labelKey = 'beta';
  } else if (releasePrerelease === true) {
    labelKey = 'preview';
  }
  return { channel, prerelease, labelKey };
}

/**
 * Whether the downloadable binary itself carries OS publisher signing (Authenticode on Windows,
 * Developer ID notarization on macOS, release keystore on Android). Independent of channel/preview.
 */
export function isDownloadArtifactOsSigned(platform: AppConfigPlatform, osSigned?: boolean): boolean {
  if (typeof osSigned === 'boolean') return osSigned;
  if (platform === 'windows' || platform === 'macos') return false;
  return true;
}

export const PublicDownloadFileSchema = z.object({
  app: z.enum(PUBLIC_DOWNLOAD_APPS),
  platform: z.enum(PUBLIC_DOWNLOAD_PLATFORMS),
  arch: z.string().min(1),
  version: z.string().min(1),
  date: z.string(),
  size: z.number().int().positive(),
  kind: z.enum(APP_RELEASE_ARTIFACT_KINDS),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  url: z.string().url(),
  channel: z.enum(APP_UPDATE_CHANNELS),
  prerelease: z.boolean(),
  osSigned: z.boolean(),
});
export type PublicDownloadFile = z.infer<typeof PublicDownloadFileSchema>;

export const PublicDownloadsResponseSchema = z.object({
  files: z.array(PublicDownloadFileSchema),
  updatedAt: z.string().nullable(),
});
export type PublicDownloadsResponse = z.infer<typeof PublicDownloadsResponseSchema>;

/**
 * Detect the visitor's OS from a User-Agent string (and optional client `navigator.maxTouchPoints`
 * to distinguish iPadOS Safari desktop-mode UAs that report "Macintosh").
 *
 * ChromeOS (`CrOS`) UAs also include `X11`, so CrOS returns `null` (unknown) before matching Linux/X11;
 * treating ChromeOS as unknown rather than Linux avoids offering a `.deb` package while still showing
 * available builds cleanly via fallback and "Other platforms".
 */
export function detectDownloadOs(
  userAgent: string,
  maxTouchPoints = 0,
): PublicDownloadPlatform | null {
  const ua = userAgent.toLowerCase();
  if (!ua) return null;
  if (/\bcros\b/.test(ua)) return null;
  if (/\bandroid\b/.test(ua)) return 'android';
  if (/\biphone\b|\bipod\b/.test(ua)) return 'ios';
  if (/\bipad\b/.test(ua)) return 'ipados';
  if (/macintosh|mac os x/.test(ua)) return maxTouchPoints > 1 ? 'ipados' : 'macos';
  if (/windows nt|win32|win64/.test(ua)) return 'windows';
  if (/\blinux\b|\bx11\b/.test(ua)) return 'linux';
  return null;
}

/**
 * Group an app's download files by platform in display order, keeping the primary default
 * installer kind first in each platform (e.g. MSI before ZIP, DMG before ZIP, DEB before Flatpak).
 */
export function groupDownloadArtifactsByPlatform(
  files: readonly PublicDownloadFile[],
): Array<{ platform: PublicDownloadPlatform; files: PublicDownloadFile[] }> {
  const groups = new Map<PublicDownloadPlatform, PublicDownloadFile[]>();
  for (const file of files) {
    const existing = groups.get(file.platform);
    if (existing) existing.push(file);
    else groups.set(file.platform, [file]);
  }
  const ordered: Array<{ platform: PublicDownloadPlatform; files: PublicDownloadFile[] }> = [];
  for (const p of PLATFORM_DISPLAY_ORDER) {
    const list = groups.get(p as PublicDownloadPlatform);
    if (list && list.length > 0) ordered.push({ platform: p as PublicDownloadPlatform, files: list });
  }
  return ordered;
}
