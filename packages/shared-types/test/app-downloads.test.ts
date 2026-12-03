import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AppReleaseArtifact } from '../src/app-updates.ts';
import {
  detectDownloadOs,
  groupDownloadArtifactsByPlatform,
  isDownloadArtifactOsSigned,
  isDownloadTargetVisible,
  pickDownloadArtifacts,
  resolveDownloadChannel,
  type PublicDownloadFile,
} from '../src/app-downloads.ts';

const hash = 'a'.repeat(64);
const base = (over: Partial<AppReleaseArtifact>): AppReleaseArtifact => ({
  app: 'viewer',
  platform: 'windows',
  arch: 'x64',
  kind: 'msi',
  url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/viewer.msi',
  sha256: hash,
  size: 1024,
  ...over,
});

describe('app-downloads shared helpers', () => {
  it('picks only direct download kinds per platform in display order', () => {
    const picked = pickDownloadArtifacts([
      base({ kind: 'velopack-full' }),
      base({ kind: 'velopack-delta' }),
      base({ kind: 'zip', arch: 'arm64' }),
      base({ kind: 'msi', arch: 'x64' }),
      base({ platform: 'linux', kind: 'tar' }),
      base({ platform: 'linux', kind: 'flatpak' }),
      base({ platform: 'linux', kind: 'deb' }),
      base({ platform: 'macos', kind: 'sparkle-zip' }),
      base({ platform: 'macos', kind: 'zip' }),
      base({ platform: 'macos', kind: 'dmg', arch: 'arm64' }),
      base({ platform: 'android', kind: 'apk', arch: 'universal' }),
    ]);

    assert.deepEqual(
      picked.map((p) => `${p.platform}:${p.kind}`),
      [
        'windows:msi',
        'windows:zip',
        'linux:deb',
        'linux:flatpak',
        'macos:dmg',
        'macos:zip',
        'android:apk',
      ],
    );
  });

  it('derives preview/beta only from prerelease flag, channel, or version tag, never from signing status', () => {
    assert.deepEqual(resolveDownloadChannel('stable', '2026.11.11'), {
      channel: 'stable',
      prerelease: false,
      labelKey: 'stable',
    });
    assert.deepEqual(resolveDownloadChannel('stable', '2026.11.11', true), {
      channel: 'stable',
      prerelease: true,
      labelKey: 'preview',
    });
    assert.deepEqual(resolveDownloadChannel('beta', '0.1.0-preview.1'), {
      channel: 'beta',
      prerelease: true,
      labelKey: 'preview',
    });
    assert.deepEqual(resolveDownloadChannel('stable', '0.1.0-preview.1'), {
      channel: 'stable',
      prerelease: true,
      labelKey: 'preview',
    });
    assert.deepEqual(resolveDownloadChannel('stable', '0.1.0-foo.preview.2'), {
      channel: 'stable',
      prerelease: true,
      labelKey: 'preview',
    });
    assert.deepEqual(resolveDownloadChannel('stable', '1.2.3-preview1'), {
      channel: 'stable',
      prerelease: true,
      labelKey: 'beta',
    });
    assert.deepEqual(resolveDownloadChannel('beta', '1.2.0'), {
      channel: 'beta',
      prerelease: true,
      labelKey: 'beta',
    });
  });

  it('tracks OS signing independently and keeps admin/hidden targets unpublished', () => {
    assert.equal(isDownloadArtifactOsSigned('windows'), false);
    assert.equal(isDownloadArtifactOsSigned('windows', true), true);
    assert.equal(isDownloadArtifactOsSigned('macos'), false);
    assert.equal(isDownloadArtifactOsSigned('android'), true);
    assert.equal(isDownloadArtifactOsSigned('android', false), false);

    const visibility = { 'viewer/windows': true, 'viewer/android': false };
    assert.equal(isDownloadTargetVisible(visibility, 'viewer', 'windows'), true);
    assert.equal(isDownloadTargetVisible(visibility, 'viewer', 'android'), false);
    assert.equal(isDownloadTargetVisible(visibility, 'studio', 'windows'), false);
    assert.equal(isDownloadTargetVisible(visibility as Record<string, boolean>, 'admin', 'windows'), false);
  });

  it('detects visitor OS from User-Agent and groups app files by platform in display order', () => {
    assert.equal(detectDownloadOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
    assert.equal(detectDownloadOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'macos');
    assert.equal(detectDownloadOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5), 'ipados');
    assert.equal(detectDownloadOs('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36'), null);
    assert.equal(detectDownloadOs('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
    assert.equal(detectDownloadOs('Mozilla/5.0 (Linux; Android 14; Pixel 7)'), 'android');
    assert.equal(detectDownloadOs('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), 'ios');
    assert.equal(detectDownloadOs('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)'), 'ipados');
    assert.equal(detectDownloadOs('CustomBrowser/1.0 (FreeBSD amd64)'), null);
    assert.equal(detectDownloadOs(''), null);

    const sampleFile = (platform: PublicDownloadFile['platform'], kind: PublicDownloadFile['kind']): PublicDownloadFile => ({
      app: 'viewer',
      platform,
      arch: 'x64',
      version: '0.1.0-preview.1',
      date: '2026-12-01T10:00:00Z',
      size: 1024,
      kind,
      sha256: hash,
      url: 'https://example.com/app',
      channel: 'stable',
      prerelease: true,
      osSigned: false,
    });
    const grouped = groupDownloadArtifactsByPlatform([
      sampleFile('android', 'apk'),
      sampleFile('windows', 'msi'),
      sampleFile('windows', 'zip'),
      sampleFile('macos', 'dmg'),
    ]);
    assert.deepEqual(
      grouped.map((g) => [g.platform, g.files.map((f) => f.kind)]),
      [
        ['windows', ['msi', 'zip']],
        ['macos', ['dmg']],
        ['android', ['apk']],
      ],
    );
  });
});
