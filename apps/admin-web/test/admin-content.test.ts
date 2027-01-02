/**
 * Admin content management (channels, videos, comments, playlists, community,
 * videos users and admin jobs): labels in both languages, job helpers and
 * URL filter parsing.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_CONTENT_PERMISSIONS, ADMIN_JOB_KINDS, ADMIN_JOB_STATUSES, RETRY_FAILED_TARGET_ID, type AdminJob } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { canRetryJob, imagesIndexed, isActiveJob, jobTargetHref, jobTargetLabel, jobTone, picturesChecked } from '../src/components/content/job-helpers';
import { JOB_KIND_LABEL } from '../src/lib/admin-jobs';
import { detailValue } from '../src/components/audit/audit-model';
import { userTierLabel } from '../src/lib/creator-tiers';
import { SYSTEM_ROLES, REVIEWER_ROLES } from '../src/lib/roles';
import { createTranslator } from '../src/i18n/translate';
import { hrefWith, pickParams } from '../src/components/content/query';

const ARABIC = /[؀-ۿ]/;
const SECTIONS = ['content', 'channels', 'videos', 'comments', 'playlists', 'community', 'users', 'jobs'] as const;

type Tree = { [key: string]: string | Tree };

function leaves(tree: Tree, prefix = ''): [string, string][] {
  return Object.entries(tree).flatMap(([k, v]) => (typeof v === 'string' ? [[`${prefix}${k}`, v] as [string, string]] : leaves(v, `${prefix}${k}.`)));
}

/** Follows a path made by leaves(); a key may itself contain dots (job kinds). */
function lookup(tree: Tree | string | undefined, path: string): string | undefined {
  if (typeof tree !== 'object') return undefined;
  if (typeof tree[path] === 'string') return tree[path] as string;
  const parts = path.split('.');
  for (let i = 1; i < parts.length; i++) {
    const found = lookup(tree[parts.slice(0, i).join('.')], parts.slice(i).join('.'));
    if (found !== undefined) return found;
  }
  return undefined;
}

const job = (over: Partial<AdminJob> = {}): AdminJob => ({
  id: 'job_1',
  kind: 'channel.sync-holds',
  targetKind: 'channel',
  targetId: 'ch_1',
  params: {},
  status: 'queued',
  attempts: 0,
  maxAttempts: 6,
  nextRunAt: null,
  lastError: null,
  result: null,
  actorId: 'usr_admin',
  createdAt: '2026-11-10T00:00:00Z',
  updatedAt: '2026-11-10T00:00:00Z',
  finishedAt: null,
  ...over,
});

describe('admin content i18n', () => {
  it('every content string exists in English and Arabic', () => {
    for (const section of SECTIONS) {
      const enTree = (en as unknown as Record<string, Tree>)[section];
      const arTree = (ar as unknown as Record<string, Tree>)[section];
      assert.ok(enTree && arTree, `${section} section missing`);
      for (const [path, value] of leaves(enTree)) {
        const arValue = lookup(arTree, path);
        assert.ok(arValue, `${section}.${path} missing in Arabic`);
        // Placeholders must survive translation.
        // A count before a noun becomes an ICU plural select in Arabic ({days, plural, ...}, #1666): same variable
        for (const ph of value.match(/\{\w+\}/g) ?? []) assert.ok(arValue.includes(ph) || arValue.includes(`${ph.slice(0, -1)}, plural,`), `${section}.${path} lost ${ph} in Arabic`);
        if (/[a-z]{3}/i.test(value.replace(/\{\w+\}/g, ''))) assert.match(arValue, ARABIC, `${section}.${path} is not Arabic`);
      }
    }
  });

  it('shows localized role and tier labels for Users, including legacy assignments', () => {
    for (const locale of ['en', 'ar'] as const) {
      const t = createTranslator(locale);
      for (const role of ['member', ...SYSTEM_ROLES, ...REVIEWER_ROLES, 'scholar'] as const) {
        const label = detailValue('role', role, t);
        assert.notEqual(label, role);
        if (locale === 'ar') assert.match(label, ARABIC);
      }
      assert.equal(userTierLabel({ id: 'member' }, locale, t), locale === 'ar' ? 'مجاني' : 'Free');
      const custom = { id: 'gold', name: 'Gold', nameAr: 'ذهبي' };
      assert.equal(userTierLabel(custom, locale, t), locale === 'ar' ? 'ذهبي' : 'Gold');
      assert.equal(userTierLabel({ ...custom, nameAr: ' ' }, locale, t), locale === 'ar' ? ar.creators.tierNameUnavailable : 'Gold');
    }
  });

  it('labels every job kind, status and target', () => {
    for (const messages of [en, ar] as unknown as Record<string, Tree>[]) {
      const jobs = messages.jobs as Record<string, Record<string, string>>;
      for (const status of ADMIN_JOB_STATUSES) assert.ok(jobs.statuses[status], `jobs.statuses.${status}`);
      for (const target of ['channel', 'video', 'user', 'billing', 'support', 'duplicates', 'site', 'erased']) assert.ok(jobs.targets[target], `jobs.targets.${target}`);
    }
  });

  it('renders a translated label for every job kind through the translator', () => {
    // Kinds contain a dot; a dot-path lookup of the raw kind finds nothing and shows the key
    for (const locale of ['en', 'ar'] as const) {
      const t = createTranslator(locale);
      for (const kind of ADMIN_JOB_KINDS) {
        const label = t(JOB_KIND_LABEL[kind]);
        assert.ok(!label.startsWith('jobs.'), `${locale}: ${kind} shows the raw key ${label}`);
        if (locale === 'ar') assert.match(label, ARABIC, `${kind} is not Arabic`);
      }
    }
  });

  it('has nav entries for every content page', () => {
    for (const key of ['channels', 'videos', 'comments', 'playlists', 'community', 'users', 'jobs']) {
      assert.ok((en.nav as Record<string, string>)[key], `en nav.${key}`);
      assert.match((ar.nav as Record<string, string>)[key], ARABIC, `ar nav.${key}`);
    }
  });
});

describe('admin job helpers', () => {
  it('treats queued, running and retrying as active', () => {
    assert.deepEqual(
      ADMIN_JOB_STATUSES.filter((status) => isActiveJob({ status })),
      ['queued', 'running', 'retrying'],
    );
  });

  it('colours failed red, retrying amber and done green', () => {
    assert.equal(jobTone('failed'), 'bad');
    assert.equal(jobTone('retrying'), 'warn');
    assert.equal(jobTone('succeeded'), 'good');
    assert.equal(jobTone('queued'), 'info');
    assert.equal(jobTone('running'), 'info');
  });

  it('only lets an admin retry a job they could have started', () => {
    assert.equal(canRetryJob(job({ kind: 'channel.transfer' }), ['channels:manage']), false);
    assert.equal(canRetryJob(job({ kind: 'channel.transfer' }), ['channels:transfer']), true);
    assert.equal(canRetryJob(job({ kind: 'user.delete-data' }), ['users:manage']), false);
    assert.equal(canRetryJob(job({ kind: 'user.delete-data' }), ['users:manage', 'content:delete']), true);
    assert.equal(canRetryJob(job({ kind: 'video.purge' }), []), false);
    for (const kind of ADMIN_JOB_KINDS) assert.equal(canRetryJob(job({ kind }), ADMIN_CONTENT_PERMISSIONS), true, kind);
  });

  it('links a job to its channel, video or videos user', () => {
    assert.equal(jobTargetHref(job({ targetKind: 'channel', targetId: 'ch_1' })), '/channels/ch_1');
    assert.equal(jobTargetHref(job({ targetKind: 'video', targetId: 'v 1' })), '/videos/v%201');
    assert.equal(jobTargetHref(job({ targetKind: 'user', targetId: 'usr_x' })), '/users/usr_x');
    assert.equal(jobTargetHref(job({ kind: 'profiles.restore-legacy', targetKind: 'user', targetId: 'legacy-profiles' })), '/legacy-profiles');
    assert.equal(jobTargetHref(job({ kind: 'videos.repair-thumbnails', targetKind: 'video', targetId: 'thumbnail-repair' })), '/media/thumbnails');
    assert.equal(jobTargetHref(job({ kind: 'search.rebuild-ownership', targetKind: 'channel', targetId: 'ownership-index' })), '/errors');
    assert.equal(jobTargetHref(job({ kind: 'search.reconcile', targetKind: 'video', targetId: 'search-index:video' })), '/errors');
    assert.equal(jobTargetHref(job({ kind: 'images.index-owners', targetKind: 'user', targetId: 'image-owners' })), '/operations/jobs');
    assert.equal(imagesIndexed(job({ kind: 'images.index-owners', result: { indexed: 12 } })), 12);
    assert.equal(imagesIndexed(job({ kind: 'images.index-owners', result: null })), null);
    assert.equal(jobTargetHref(job({ kind: 'images.write-anew', targetKind: 'user', targetId: 'stored-images' })), '/operations/jobs');
    assert.deepEqual(picturesChecked(job({ kind: 'images.write-anew', result: { checked: 12, written: 3, left: 0 } })), { checked: 12, written: 3 });
    assert.equal(picturesChecked(job({ kind: 'images.write-anew', result: null })), null);
    assert.equal(picturesChecked(job({ kind: 'images.index-owners', result: { checked: 12, written: 3 } })), null);
    assert.equal(imagesIndexed(job({ kind: 'user.ban' as never, result: { indexed: 12 } })), null);
    assert.equal(jobTargetHref(job({ kind: 'search.repair-objects', targetKind: 'video', targetId: 'index-repairs' })), '/errors');
  });
});

describe('what a job is about', () => {
  // Each with the target its code stores
  const SITE: Array<[AdminJob['kind'], AdminJob['targetKind'], string]> = [
    ['images.index-owners', 'user', 'image-owners'],
    ['images.write-anew', 'user', 'stored-images'],
    ['search.rebuild-admin-lists', 'user', 'admin-list-indexes'],
    ['profiles.restore-legacy', 'user', 'legacy-profiles'],
    ['profiles.repair-emails', 'user', 'profile-emails'],
    ['captions.finish-changes', 'video', 'caption-versions'],
    ['captions.recover-transcripts', 'video', 'caption-transcripts'],
    ['videos.repair-thumbnails', 'video', 'thumbnail-repair'],
    ['discovery.rank', 'video', 'discovery-rails'],
    ['processing.retry-all', 'video', 'processing-retry'],
    ['search.repair-objects', 'video', 'index-repairs'],
    ['search.reconcile', 'video', 'search-index:channel'],
    ['search.rebuild-ownership', 'channel', 'ownership-index'],
    ['live.purge-streams', 'video', 'live-streams'],
    ['help.sync', 'video', 'help-sync'],
    ['analytics.lake-rebuild', 'video', 'analytics-lake'],
    ['media.sweep-originals', 'video', 'media-originals'],
    ['retention.purge-deleted', 'video', 'retention-purge'],
    ['jobs.retry-failed', 'video', RETRY_FAILED_TARGET_ID],
    ['duplicates.scan', 'duplicates', 'all-channels'],
    ['duplicates.scan', 'duplicates', 'reconcile'],
  ];

  it('says "Whole site" for a job over the whole site, without its code name', () => {
    for (const [kind, targetKind, targetId] of SITE) assert.deepEqual(jobTargetLabel({ kind, targetKind, targetId }), { label: 'jobs.targets.site', id: null }, kind);
    assert.equal(en.jobs.targets.site, 'Whole site');
    assert.equal(ar.jobs.targets.site, 'الموقع كله');
  });

  it('keeps the kind and the id of a real channel, video or user', () => {
    assert.deepEqual(jobTargetLabel({ kind: 'channel.purge', targetKind: 'channel', targetId: 'ch_1' }), { label: 'jobs.targets.channel', id: 'ch_1' });
    assert.deepEqual(jobTargetLabel({ kind: 'video.purge', targetKind: 'video', targetId: 'v1' }), { label: 'jobs.targets.video', id: 'v1' });
    assert.deepEqual(jobTargetLabel({ kind: 'user.sync-holds', targetKind: 'user', targetId: 'usr_1' }), { label: 'jobs.targets.user', id: 'usr_1' });
    assert.deepEqual(jobTargetLabel({ kind: 'duplicates.scan', targetKind: 'duplicates', targetId: 'ch_1' }), { label: 'jobs.targets.duplicates', id: 'ch_1' });
    assert.deepEqual(jobTargetLabel({ kind: 'user.erase-media', targetKind: 'user', targetId: 'deleted-user' }), { label: 'jobs.targets.erased', id: null });
  });
});

describe('content list filters', () => {
  const spec = { q: 'text', status: ['active', 'suspended'], from: 'date', page: 'page' } as const;

  it('keeps only allowed keys and valid values', () => {
    assert.deepEqual(
      pickParams({ q: '  hello ', status: 'bogus', from: '2026-11-01', page: '3', other: 'x' }, spec),
      { q: 'hello', from: '2026-11-01', page: '3' },
    );
    assert.deepEqual(pickParams({ status: ['suspended', 'active'], from: '11/01/2026', page: '1' }, spec), { status: 'suspended' });
    assert.deepEqual(pickParams({ page: '999999' }, spec), { page: '10000' });
    assert.equal(pickParams({ q: 'x'.repeat(500) }, spec).q.length, 200);
  });

  it('builds hrefs that drop empty values', () => {
    assert.equal(hrefWith('/videos', { q: 'a b', status: '' }), '/videos?q=a+b');
    assert.equal(hrefWith('/videos', { q: 'a' }, { page: '2' }), '/videos?q=a&page=2');
    assert.equal(hrefWith('/videos', { page: '2' }, { page: undefined }), '/videos');
  });
});
