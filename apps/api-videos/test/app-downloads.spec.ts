/**
 * Public GET /api/app-config/downloads (owner decisions 2026-12-02):
 * - Gated by appDownloads feature switch (404 feature_off when off)
 * - Cached (Cache-Control: public, max-age=300), read-only
 * - Excludes quarantined releases, private/admin releases, and platforms hidden in downloads-visibility
 * - Selects direct download artifacts per platform (msi/zip, deb/flatpak, dmg/zip, apk)
 * - Preserves "NOT SIGNED DOESNT MEAN PREVIEW" and independent OS signing status
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DOWNLOADS_VISIBILITY_KV_KEY, forgetFeatureSwitches } from '@al-ummah/shared-types';
import worker from '../src/index';
import { buildPublicDownloads } from '../src/lib/app-updates/downloads';
import { emptyReleases, RELEASES_KEY, type ReleasesDocument } from '../src/lib/app-updates/releases';
import { computeFeatures, forgetFeatureCaches } from '../src/lib/features';

class MemoryKV {
  values = new Map<string, string>();
  async get(key: string, opts?: { type?: string }) {
    const raw = this.values.get(key);
    if (raw === undefined) return null;
    return opts?.type === 'json' ? JSON.parse(raw) : raw;
  }
  async put(key: string, value: string) {
    this.values.set(key, value);
  }
  async delete(key: string) {
    this.values.delete(key);
  }
}

function searchDbWithAppDownloads(enabled: boolean) {
  const raw = new DatabaseSync(':memory:');
  const dir = join(process.cwd(), 'migrations', 'search');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    raw.exec(readFileSync(join(dir, f), 'utf8'));
  }
  raw.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, updated_at, updated_by) VALUES ('appDownloads', ?, '2026-12-02T00:00:00Z', 'test')")
    .run(enabled ? 1 : 0);
  const exec = (sql: string, args: unknown[]) => {
    const stmt = raw.prepare(sql);
    const params = args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: stmt.all(...params).map((r) => ({ ...r })), success: true };
    stmt.run(...params);
    return { results: [], success: true };
  };
  const stmtWrap = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => stmtWrap(sql, next),
    first: async () => (exec(sql, args).results[0] as unknown) ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
  });
  return { prepare: (sql: string) => stmtWrap(sql) };
}

const SHA = 'b'.repeat(64);

function seededReleases(): ReleasesDocument {
  const idx = emptyReleases();
  idx.updatedAt = '2026-12-02T12:00:00Z';
  idx.keys['AlUmmahNowDesktop'] = { serial: 1, keys: ['secret-internal-key'] } as never;
  idx.quarantined = [
    { repo: 'AlUmmahNowDesktop', tag: 'v0.9.9-bad', reason: 'bad_signature', source: 'github', at: '2026-12-02T01:00:00Z' },
  ];
  idx.entries = {
    'viewer/windows/stable': {
      app: 'viewer',
      platform: 'windows',
      channel: 'stable',
      repo: 'AlUmmahNowDesktop',
      tag: 'v0.1.0-preview.1',
      version: '0.1.0-preview.1',
      publishedAt: '2026-12-01T10:00:00Z',
      signed: false,
      artifacts: [
        { app: 'viewer', platform: 'windows', arch: 'x64', kind: 'velopack-full', url: 'https://example.com/viewer.nupkg', sha256: SHA, size: 50_000_000 },
        { app: 'viewer', platform: 'windows', arch: 'x64', kind: 'msi', url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/AlUmmahNow-0.1.0-preview.1-win-x64.msi', sha256: SHA, size: 42_000_000 },
        { app: 'viewer', platform: 'windows', arch: 'x64', kind: 'zip', url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/AlUmmahNow-0.1.0-preview.1-win-x64.zip', sha256: SHA, size: 39_000_000 },
      ],
      notes: { en: 'First desktop preview', ar: 'أول إصدار معاينة لسطح المكتب' },
    },
    'studio/linux/stable': {
      app: 'studio',
      platform: 'linux',
      channel: 'stable',
      repo: 'AlUmmahNowDesktop',
      tag: 'v0.1.0-preview.1',
      version: '0.1.0-preview.1',
      publishedAt: '2026-12-01T10:00:00Z',
      signed: true,
      artifacts: [
        { app: 'studio', platform: 'linux', arch: 'x64', kind: 'deb', url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/studio.deb', sha256: SHA, size: 30_000_000 },
        { app: 'studio', platform: 'linux', arch: 'x64', kind: 'flatpak', url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/studio.flatpak', sha256: SHA, size: 32_000_000 },
      ],
      notes: { en: 'Studio Linux preview', ar: 'معاينة الاستوديو لنظام لينكس' },
    },
    'viewer/android/stable': {
      app: 'viewer',
      platform: 'android',
      channel: 'stable',
      repo: 'AlUmmahNowAndroid',
      tag: 'v2026.11.11',
      version: '2026.11.11',
      publishedAt: '2026-11-11T12:00:00Z',
      signed: false,
      artifacts: [
        { app: 'viewer', platform: 'android', arch: 'universal', kind: 'apk', url: 'https://github.com/Al-Ummah-Now/AlUmmahNowAndroid/releases/download/v2026.11.11/alummahnow-2026.11.11.apk', sha256: SHA, size: 24_000_000 },
      ],
      notes: { en: 'Android stable release', ar: 'إصدار أندرويد المستقر' },
    },
    'admin/windows/stable': {
      app: 'admin',
      platform: 'windows',
      channel: 'stable',
      repo: 'AlUmmahNowDesktop',
      tag: 'admin-windows-v1.0.0',
      version: '1.0.0',
      publishedAt: '2026-12-01T00:00:00Z',
      signed: true,
      private: true,
      artifacts: [
        { app: 'admin', platform: 'windows', arch: 'x64', kind: 'msi', url: 'https://example.com/admin.msi', sha256: SHA, size: 10_000_000 },
      ],
      notes: { en: 'Admin', ar: 'الإدارة' },
    },
    'tools/windows/beta': {
      app: 'tools',
      platform: 'windows',
      channel: 'beta',
      repo: 'AlUmmahNowDesktop',
      tag: 'v0.9.9-bad',
      version: '0.9.9-bad',
      publishedAt: '2026-12-01T00:00:00Z',
      signed: false,
      artifacts: [
        { app: 'tools', platform: 'windows', arch: 'x64', kind: 'msi', url: 'https://example.com/bad.msi', sha256: SHA, size: 10_000_000 },
      ],
      notes: { en: 'Bad', ar: 'سيء' },
    },
  };
  return idx;
}

describe('GET /api/app-config/downloads', () => {
  beforeEach(() => {
    forgetFeatureSwitches();
    forgetFeatureCaches();
  });

  it('returns 404 feature_off (private, no-store) when appDownloads switch is off', async () => {
    const kv = new MemoryKV();
    await kv.put(RELEASES_KEY, JSON.stringify(seededReleases()));
    await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify({ 'viewer/windows': true }));
    const env = { APP_CONFIG: kv, SEARCH_DB: searchDbWithAppDownloads(false) } as never;

    for (const path of ['/api/app-config/downloads', '/api/v1/app-config/downloads']) {
      const res = await worker.fetch(new Request(`https://api.test${path}`), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
      assert.equal(res.status, 404, path);
      assert.equal(res.headers.get('Cache-Control'), 'private, no-store', path);
      assert.equal(((await res.json()) as any).code, 'feature_off');
    }
  });

  it('returns 404 feature_off (private, no-store) and reports appDownloads:false in /api/me/features when switch is on but catalogue is empty', async () => {
    const kv = new MemoryKV();
    await kv.put(RELEASES_KEY, JSON.stringify(seededReleases()));
    // Switch ON, visibility empty -> nothing publicly visible!
    const env = { APP_CONFIG: kv, SEARCH_DB: searchDbWithAppDownloads(true) } as never;

    const res = await worker.fetch(new Request('https://api.test/api/v1/app-config/downloads'), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(((await res.json()) as any).code, 'feature_off');

    const featuresEmpty = await computeFeatures(env, { userId: null });
    assert.equal(featuresEmpty.appDownloads, false);

    // Enable one visible target -> /api/me/features reports appDownloads:true
    forgetFeatureCaches();
    await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify({ 'viewer/windows': true }));
    const featuresVisible = await computeFeatures(env, { userId: null });
    assert.equal(featuresVisible.appDownloads, true);
  });

  it('excludes admin builds even when marked private:false and visibility is somehow set', async () => {
    const kv = new MemoryKV();
    const doc = seededReleases();
    doc.entries['admin/windows/stable'].private = false;
    await kv.put(RELEASES_KEY, JSON.stringify(doc));
    // Direct catalogue filter ignores admin/* even if forced past KV schema validation
    const built = buildPublicDownloads(doc, { 'viewer/windows': true, 'admin/windows': true } as never);
    assert.equal(built.files.some((f) => (f.app as string) === 'admin'), false);
    assert.equal(built.files.some((f) => f.app === 'viewer'), true);

    // Worker endpoint rejects invalid admin/* keys in KV visibility and returns 404 when nothing else is visible
    await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify({ 'admin/windows': true }));
    const env = { APP_CONFIG: kv, SEARCH_DB: searchDbWithAppDownloads(true) } as never;
    const res = await worker.fetch(new Request('https://api.test/api/v1/app-config/downloads'), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    assert.equal(res.status, 404);
  });

  it('serves cached, public, non-quarantined, visible installers and keeps unsigned != preview', async () => {
    const kv = new MemoryKV();
    await kv.put(RELEASES_KEY, JSON.stringify(seededReleases()));
    // Windows viewer + Linux studio visible; Android viewer stays hidden!
    await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify({ 'viewer/windows': true, 'studio/linux': true, 'viewer/android': false }));
    const env = { APP_CONFIG: kv, SEARCH_DB: searchDbWithAppDownloads(true) } as never;

    const res = await worker.fetch(new Request('https://api.test/api/v1/app-config/downloads'), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=300');
    const body: any = await res.json();
    assert.equal(body.updatedAt, '2026-12-02T12:00:00Z');
    assert.deepEqual(
      body.files.map((f: any) => `${f.app}/${f.platform}/${f.kind}`),
      ['viewer/windows/msi', 'viewer/windows/zip', 'studio/linux/deb', 'studio/linux/flatpak'],
    );
    assert.equal(body.files[0].version, '0.1.0-preview.1');
    assert.equal(body.files[0].prerelease, true);
    assert.equal(body.files[0].osSigned, false);
    assert.equal('quarantined' in body, false);
    assert.equal('keys' in body, false);
    assert.equal(JSON.stringify(body).includes('secret-internal-key'), false);

    // Enable Android too -> stable 2026.11.11 even though release manifest signed:false -> NOT preview!
    await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify({ 'viewer/windows': true, 'viewer/android': true }));
    const res2 = await worker.fetch(new Request('https://api.test/api/app-config/downloads'), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    const body2: any = await res2.json();
    const apk = body2.files.find((f: any) => f.platform === 'android');
    assert.ok(apk);
    assert.equal(apk.version, '2026.11.11');
    assert.equal(apk.channel, 'stable');
    assert.equal(apk.prerelease, false, 'unsigned manifest never flips stable 2026.11.11 into preview');
    assert.equal(apk.osSigned, true);

    // A release marked prerelease:true (e.g. GitHub pre-release 2026.11.11) keeps prerelease:true regardless of version suffix
    const idxWithPre = seededReleases();
    idxWithPre.entries['studio/linux/stable'].version = '2026.11.11';
    idxWithPre.entries['studio/linux/stable'].tag = 'v2026.11.11';
    idxWithPre.entries['studio/linux/stable'].prerelease = true;
    await kv.put(RELEASES_KEY, JSON.stringify(idxWithPre));
    await kv.put(DOWNLOADS_VISIBILITY_KV_KEY, JSON.stringify({ 'studio/linux': true }));
    const res3 = await worker.fetch(new Request('https://api.test/api/v1/app-config/downloads'), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    const body3: any = await res3.json();
    assert.equal(body3.files[0].version, '2026.11.11');
    assert.equal(body3.files[0].prerelease, true);
  });
});
