import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdminJob, SearchDb } from '@al-ummah/shared-types';
import { DuplicateJobStatus } from '../src/endpoints/duplicates/collection';
import { VideoDelete } from '../src/endpoints/video/videoDelete';
import { VideoPermanentDelete } from '../src/endpoints/video/videoPermanentDelete';
import { setVideoPublished } from '../src/lib/admin/service';
import { createJob } from '../src/lib/admin/jobs';
import { previewDuplicateBulk, requestDuplicateBulk } from '../src/lib/duplicates/manage-removal';
import worker from '../src/index';
import { duplicateDecision } from '../src/lib/duplicates/decision-request';
import type { DuplicateJobEnv } from '../src/lib/duplicates/jobs';
import { dismissDuplicateGroup, readDuplicateGroup, readDuplicateGroups, setDuplicateKeeper } from '../src/lib/duplicates/groups';
import { localGroupScope } from '../src/lib/duplicates/group-index';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from '../src/lib/duplicates/leases';
import {
  finalizeDuplicatePurge, readRemoval, resolveDuplicateRedirect, runDuplicateRemovalStep, runDuplicateRestoreStep, type RemovalEnv,
} from '../src/lib/duplicates/removal-job';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

test('a removal lease claims all overlapping video IDs or claims none', async () => {
  const db = new SqliteD1();
  try {
    const search = db as unknown as SearchDb;
    await withDuplicateVideoLeases(search, ['video-b', 'video-a'], async (lease) => {
      assert.equal(await lease.renew(), true);
      await assert.rejects(withDuplicateVideoLeases(search, ['video-c', 'video-b'], async () => true), DuplicateVideoBusy);
      assert.equal(db.count('duplicate_video_leases'), 2);
      assert.equal(await withDuplicateVideoLeases(search, ['video-c'], async () => true), true);
    });
    assert.equal(db.count('duplicate_video_leases'), 0);
  } finally {
    db.db.close();
  }
});

test('duplicate management endpoints turn off in both locales while the anonymous resolver survives', async () => {
  const db = new SqliteD1();
  try {
    await db.prepare(`
      INSERT INTO duplicate_removals (video_id, keeper_id, channel_id, job_id, state, journal_json, public_redirect)
      VALUES ('old-id', 'keeper-id', 'ch', 'removed-job', 'purged', '{}', 1)
    `).run();
    const env = {
      FEATURES_FORCE_OFF: 'duplicates', ENVIRONMENT: 'test', SEARCH_DB: db,
      videos: new MemoryBucket({ 'keeper-id': videoFixture({ id: 'keeper-id', channelId: 'ch', visibility: 'public' }) }),
      channels: new MemoryBucket({ ch: { id: 'ch', userId: 'creator' } }),
    };
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    for (const locale of ['en', 'ar']) {
      const headers = { 'X-App-Locale': locale };
      const response = await worker.fetch(new Request('https://videos.example/api/v1/duplicates/groups', { headers }), env as never, ctx as never);
      assert.equal(response.status, 404);
      const failure = await response.json() as { code: string; feature: string; lang: string };
      assert.deepEqual([failure.code, failure.feature, failure.lang], ['feature_off', 'duplicates', locale]);
      const resolver = await worker.fetch(new Request('https://videos.example/api/v1/duplicates/resolve/old-id', { headers }), env as never, ctx as never);
      assert.equal(resolver.status, 200);
      assert.deepEqual(await resolver.json(), { success: true, data: { targetId: 'keeper-id', format: 'video', permanent: true } });
      assert.equal(resolver.headers.get('Cache-Control'), 'no-store');
    }
  } finally {
    db.db.close();
  }
});


test('a duplicate decision replays its original result and rejects a changed payload', async () => {
  const db = new SqliteD1();
  try {
    const env = { SEARCH_DB: db } as unknown as DuplicateJobEnv;
    const actor = { staff: true, id: 'reviewer' };
    const input = { revision: 'reviewed' };
    const decide = (body: typeof input, apply: () => Promise<unknown>) =>
      duplicateDecision(env, actor, 'dismiss', 'group', 'submit', body, apply);
    await assert.rejects(decide(input, async () => { throw new Error('stale revision'); }), /stale revision/);
    const result = { groupId: 'group' };
    let release!: () => void;
    let reserved!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { reserved = resolve; });
    const decision = decide(input, async () => {
      reserved();
      await held;
      return result;
    });
    await reached;
    try {
      await assert.rejects(decide(input, async () => assert.fail('concurrent action')), { code: 'job_in_progress' });
    } finally {
      release();
    }
    assert.deepEqual(await decision, result);
    assert.deepEqual(await decide(input, async () => assert.fail('replayed action')), result);
    await assert.rejects(decide({ revision: 'other' }, async () => assert.fail('conflicting action')), {
      code: 'idempotency_conflict',
    });
  } finally {
    db.db.close();
  }
});


test('exact duplicate removal keeps the source recoverable and restore clears the redirect', async () => {
  const db = new SqliteD1();
  const channelId = 'duplicates-channel';
  const actorId = 'owner';
  const at = new Date().toISOString();
  const fixture = (id: string) => videoFixture({
    id, channelId, visibility: 'public', status: 'ready', isReady: true, duration: 120,
  });
  const track = { id: 'caption', language: 'en', format: 'vtt', status: 'ready', url: '/api/videos/removed/subtitles/en' };
  const chapters = { chapters: [{ id: 'chapter', startTime: 0, title: 'Beginning' }], source: 'manual', parsedAt: at, version: 1 };
  const videos = new MemoryBucket({ removed: { ...fixture('removed'), chapters, subtitles: [track] }, keeper: fixture('keeper') });
  class CaptionBucket extends MemoryBucket {
    override async get(key: string) {
      const result = await super.get(key);
      return result && { ...result, body: await result.text() };
    }
  }
  const subtitles = new CaptionBucket({ 'removed/en.vtt': 'WEBVTT' });
  const playlists = new MemoryBucket({
    playlist: { id: 'playlist', channelId, userId: actorId, videos: ['removed', 'removed'], coverVideoId: 'removed', title: 'List' },
    auto: { id: 'auto', channelId, userId: actorId, videos: ['removed'], title: 'Sorted', sortMode: 'auto', sortField: 'title', sortDirection: 'asc',
      videoAddedAt: { removed: at } },
  });
  const env = {
    SEARCH_DB: db, videos, channels: new MemoryBucket({ [channelId]: { id: channelId, userId: actorId } }),
    playlists, subtitles, queue: new MemoryQueue(), ADMIN_JOBS_QUEUE: new MemoryQueue(),
  } as unknown as RemovalEnv;
  const job: AdminJob = {
    id: 'remove-job', kind: 'duplicates.remove', targetKind: 'duplicates', targetId: channelId,
    params: { channelId },
    actorId, status: 'running', attempts: 1, maxAttempts: 4, result: null, nextRunAt: null, lastError: null,
    createdAt: at, updatedAt: at, finishedAt: null,
  };
  try {
    await db.prepare("INSERT INTO feature_switches (key, enabled, updated_by, updated_at) VALUES ('duplicates', 1, ?, ?)").bind(actorId, at).run();
    await runOwnershipPass(env as never, 'playlist', { maxPages: 10 });
    await db.batch(['removed', 'keeper'].map((id) => db.prepare(`
      INSERT INTO duplicate_evidence (video_id, channel_id, source_revision, input_revision,
        evidence_revision, content_hash, evidence_json, indexed_at)
      VALUES (?, ?, 'source', 'input', 'revision', 'hash', ?, ?)
    `).bind(id, channelId, JSON.stringify({ contentHash: 'hash', titles: [] }), at)));
    for (const groupId of ['group-a', 'group-b']) {
      await db.batch([
        db.prepare(`
          INSERT INTO duplicate_groups (id, scope_key, channel_id, group_key, confidence, member_count)
          VALUES (?, ?, ?, ?, 'exact', 2)
        `).bind(groupId, localGroupScope(channelId, false), channelId, groupId),
        ...['removed', 'keeper'].map((id) => db.prepare(`
          INSERT INTO duplicate_group_members (group_id, video_id, channel_id, evidence_revision)
          VALUES (?, ?, ?, 'revision')
        `).bind(groupId, id, channelId)),
      ]);
    }
    const page = await readDuplicateGroups(env, { id: actorId, staff: false }, { channelId, limit: 1 });
    assert.deepEqual(page?.items.map(({ id }) => id), ['group-a']);
    assert.equal(page?.nextCursor, null);
    const actor = { id: actorId, staff: false };
    const group = await readDuplicateGroup(env, actor, 'group-a', false);
    assert.ok(group);
    job.params.selections = [{
      videoId: 'removed', keeperId: 'keeper', channelId, exactOnly: true, groupId: group.id, revision: group.revision,
    }];
    const preview = await previewDuplicateBulk(env, actor, 'preview', channelId);
    assert.ok(preview.previewId);
    await dismissDuplicateGroup(env, group);
    await assert.rejects(requestDuplicateBulk(env, actor, 'submit', preview.previewId), { code: 'ineligible_selection' });
    assert.deepEqual(await runDuplicateRemovalStep(env, job), { done: true, result: { code: 'ineligible_selection', processed: 0 } });
    assert.equal(videos.read('removed')?.isDeleted, undefined);
    await db.prepare('DELETE FROM duplicate_pair_decisions').run();
    assert.equal(await setDuplicateKeeper(env, group, 'removed'), true);
    assert.deepEqual(await runDuplicateRemovalStep(env, job), { done: true, result: { code: 'stale_revision', processed: 0 } });
    const pinned = await readDuplicateGroup(env, actor, group.id, false);
    assert.ok(pinned);
    assert.equal(await setDuplicateKeeper(env, pinned, null), true);
    const repinned = await readDuplicateGroup(env, actor, group.id, false);
    assert.ok(repinned);
    (job.params.selections as Array<{ revision: string }>)[0].revision = repinned.revision;
    for (let step = 0; step < 7; step++) {
      const outcome = await runDuplicateRemovalStep(env, job);
      assert.ok('done' in outcome);
      job.result = outcome.result ?? null;
      if (outcome.done) break;
      job.params = outcome.params;
    }
    assert.deepEqual(job.result, { processed: 1, total: 1 });
    assert.equal((await readRemoval(env, 'removed'))?.state, 'removed');
    assert.deepEqual(playlists.read('playlist')?.videos, ['keeper']);
    assert.equal(playlists.read('playlist')?.coverVideoId, 'keeper');
    assert.deepEqual(playlists.read('auto')?.videos, ['keeper']);
    assert.deepEqual(playlists.read('auto')?.videoAddedAt, { keeper: at });
    assert.deepEqual(videos.read('keeper')?.chapters, chapters);
    const targetCaption = await subtitles.head('keeper/en.vtt');
    assert.ok(targetCaption);
    assert.notEqual(targetCaption.etag, (await subtitles.head('removed/en.vtt'))?.etag);
    assert.equal(videos.read('keeper')?.subtitles?.[0]?.language, 'en');
    const redirect = await resolveDuplicateRedirect(env, 'removed');
    assert.equal(redirect?.targetId, 'keeper');
    assert.equal(redirect?.permanent, false);
    assert.equal((await (await videos.get('removed'))?.json())?.isDeleted, true);
    const restore = await runDuplicateRestoreStep(env, {
      ...job, id: 'restore-job', kind: 'duplicates.restore', targetId: 'removed', params: { videoId: 'removed' }, result: null,
    });
    assert.deepEqual(restore, { done: true, result: { processed: 1, total: 1 } });
    assert.equal((await readRemoval(env, 'removed'))?.state, 'restored');
    assert.equal(await resolveDuplicateRedirect(env, 'removed'), null);
    assert.equal(await subtitles.head('keeper/en.vtt'), null);
    assert.ok(await subtitles.head('removed/en.vtt'));
    assert.deepEqual(subtitles.read('keeper/metadata.json')?.tracks, []);
    assert.deepEqual(videos.read('keeper')?.subtitles, []);
    assert.equal(videos.read('keeper')?.chapters, undefined);
    assert.deepEqual(playlists.read('playlist')?.videos, ['removed', 'removed']);
    assert.equal(playlists.read('playlist')?.coverVideoId, 'removed');
    assert.deepEqual(playlists.read('auto')?.videos, ['removed']);
    assert.deepEqual(playlists.read('auto')?.videoAddedAt, { removed: at });
    assert.equal((await (await videos.get('removed'))?.json())?.isDeleted, false);
    await videos.delete('removed');
    await db.prepare("UPDATE duplicate_removals SET state = 'removed', public_redirect = 1 WHERE video_id = 'removed'").run();
    await finalizeDuplicatePurge(env, 'removed', true);
    assert.equal((await resolveDuplicateRedirect(env, 'removed'))?.permanent, true);
    await finalizeDuplicatePurge(env, 'removed', false);
    assert.equal(await readRemoval(env, 'removed'), null);
  } finally {
    db.db.close();
  }
});


test('job status rechecks the origin channel role and an editor’s upload ownership', async () => {
  const db = new SqliteD1();
  try {
    const actorId = 'reviewer';
    const channels = new MemoryBucket({ ch: { id: 'ch', userId: 'owner', members: [{ userId: actorId, role: 'admin' }] } });
    const videos = new MemoryBucket({ other: videoFixture({ id: 'other', channelId: 'ch', userId: 'owner', uploadedBy: 'owner' }) });
    const env = { SEARCH_DB: db, channels, videos, ADMIN_JOBS_QUEUE: new MemoryQueue() };
    const job = await createJob(env as never, {
      kind: 'duplicates.remove', targetKind: 'duplicates', targetId: 'group', actorId,
      params: { channelId: 'ch', selections: [{ videoId: 'other' }] },
    });
    await db.prepare("INSERT INTO admin_job_log (job_id, at, event) VALUES (?, ?, 'started')").bind(job.id, job.createdAt).run();
    const app = buildApp((router) => router.get('/jobs/:jobId', DuplicateJobStatus), { userId: actorId });
    const status = () => app.request('/jobs/' + job.id, { headers: { channelId: 'unrelated' } }, env);
    const initial = await status();
    assert.equal(initial.status, 200);
    const startedAt = (await initial.json() as { data: { startedAt: string } }).data.startedAt;
    const bulk = await createJob(env as never, {
      kind: 'duplicates.bulk-remove', targetKind: 'duplicates', targetId: 'preview', actorId,
      params: { selections: [{ channelId: 'ch', videoId: 'other' }] },
    });
    assert.equal((await app.request('/jobs/' + bulk.id, {}, env)).status, 200);
    await channels.put('ch', JSON.stringify({ id: 'ch', userId: 'owner', members: [{ userId: actorId, role: 'editor' }] }));
    assert.equal((await status()).status, 404);
    assert.equal((await app.request('/jobs/' + bulk.id, {}, env)).status, 404);
    await videos.put('other', JSON.stringify(videoFixture({ id: 'other', channelId: 'ch', userId: 'owner', uploadedBy: actorId })));
    assert.equal((await status()).status, 200);
    await videos.put('other', JSON.stringify(videoFixture({ id: 'other', channelId: 'other-channel', userId: 'owner', uploadedBy: actorId })));
    assert.equal((await status()).status, 404);
    assert.equal(startedAt, job.createdAt);
  } finally {
    db.db.close();
  }
});

test('ordinary video writes report a conflict while duplicate management holds the video lease', async () => {
  const db = new SqliteD1();
  try {
    const videos = new MemoryBucket({ video: videoFixture({ id: 'video', channelId: 'ch', userId: 'owner' }) });
    const env = { SEARCH_DB: db, videos, channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner' } }) };
    const app = buildApp((router) => {
      router.delete('/videos/:id', VideoDelete);
      router.delete('/videos/:id/permanent', VideoPermanentDelete);
    }, { userId: 'owner' });
    await withDuplicateVideoLeases(db as unknown as SearchDb, ['video'], async () => {
      for (const path of ['/videos/video', '/videos/video/permanent']) {
        const result = await app.request(path, { method: 'DELETE', headers: { channelId: 'ch' } }, env);
        assert.equal(result.status, 409);
        assert.equal((await result.json() as { code: string }).code, 'job_in_progress');
      }
      await assert.rejects(setVideoPublished(env as never, 'video', false, 'admin'), DuplicateVideoBusy);
    });
    assert.equal(videos.read('video')?.isDeleted, undefined);
  } finally {
    db.db.close();
  }
});
