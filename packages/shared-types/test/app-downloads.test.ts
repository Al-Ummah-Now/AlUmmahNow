import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AppReleaseArtifact } from '../src/app-updates.ts';
import {
  isDownloadArtifactOsSigned,
  isDownloadTargetVisible,
  pickDownloadArtifacts,
  resolveDownloadChannel,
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
});
