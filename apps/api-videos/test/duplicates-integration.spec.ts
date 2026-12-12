import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdminJob, SearchDb } from '@al-ummah/shared-types';
import worker from '../src/index';
import { duplicateDecision } from '../src/lib/duplicates/decision-request';
import type { DuplicateJobEnv } from '../src/lib/duplicates/jobs';
import { readDuplicateGroups } from '../src/lib/duplicates/groups';
import { localGroupScope } from '../src/lib/duplicates/group-index';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from '../src/lib/duplicates/leases';
import {
  readRemoval, resolveDuplicateRedirect, runDuplicateRemovalStep, runDuplicateRestoreStep, type RemovalEnv,
} from '../src/lib/duplicates/removal-job';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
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
  const env = { FEATURES_FORCE_OFF: 'duplicates', ENVIRONMENT: 'test' };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  for (const locale of ['en', 'ar']) {
    const headers = { 'X-App-Locale': locale };
    const response = await worker.fetch(new Request('https://videos.example/api/v1/duplicates/groups', { headers }), env as never, ctx as never);
    assert.equal(response.status, 404);
    const failure = await response.json() as { code: string; feature: string; lang: string };
    assert.equal(failure.code, 'feature_off');
    assert.equal(failure.feature, 'duplicates');
    assert.equal(failure.lang, locale);
    const resolver = await worker.fetch(new Request('https://videos.example/api/v1/duplicates/resolve/test-id', { headers }), env as never, ctx as never);
    assert.equal(resolver.status, 404);
    assert.equal((await resolver.json() as { code: string }).code, 'not_found');
    assert.equal(resolver.headers.get('Cache-Control'), 'no-store');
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
  const videos = new MemoryBucket({ removed: fixture('removed'), keeper: fixture('keeper') });
  const env = {
    SEARCH_DB: db, videos, channels: new MemoryBucket({ [channelId]: { id: channelId, userId: actorId } }),
    playlists: new MemoryBucket(), queue: new MemoryQueue(),
  } as unknown as RemovalEnv;
  const job: AdminJob = {
    id: 'remove-job', kind: 'duplicates.remove', targetKind: 'duplicates', targetId: channelId,
    params: { selections: [{ videoId: 'removed', keeperId: 'keeper', channelId, exactOnly: true }] },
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
    for (let step = 0; step < 5; step++) {
      const outcome = await runDuplicateRemovalStep(env, job);
      assert.ok('done' in outcome);
      job.result = outcome.result ?? null;
      if (outcome.done) break;
    }
    assert.deepEqual(job.result, { processed: 1, total: 1 });
    assert.equal((await readRemoval(env, 'removed'))?.state, 'removed');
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
    assert.equal((await (await videos.get('removed'))?.json())?.isDeleted, false);
  } finally {
    db.db.close();
  }
});
