import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findCopies, withoutCopies, type CopySource } from '../src/lib/playlistSuggest/copies';
import { oneNameEach, type NamedGroup } from '../src/lib/playlistSuggest/group';
import { queueSuggestScan } from '../src/lib/playlistSuggest/scan-job';
import playlistSuggestionsRouter from '../src/routers/playlist-suggestions.router';
import { buildApp, drainJobs, JobsQueue, MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

/**
 * One video uploaded twice (wiki AUN-PLAYLIST-SUGGEST D23, owner 2026-12-31): one episode stood twice in the
 * picker's Suggested row, and ticking one made the other go.
 */
const CHANNEL = 'ch-copies';
const EPISODES = ['مذكرات حجة الإسلام الغزالي', 'رحلة فريدة', 'رحلة رفاعة الطهطاوي إلى باريس', 'مذكرات نوبار', 'مذكرات أحمد الشقيري'];
const season4 = (n: number, name = EPISODES[n - 1]) => `ويبقى الأثر 4 ｜ ${n}. ${name} ｜ محمد إلهامي`;
const MINUTE = 60;

interface Video { title: string; titleLocalized?: Record<string, string>; duration?: number; isPublic?: boolean; createdAt?: string }
type Item = { reason: string; number: number | null; video: { id: string } };

/** The channel after a full scan, asked through the real routes. */
async function channel(videos: Record<string, Video>, held: string[], run: (ask: {
  picker: (seed?: string[], limit?: number) => Promise<Item[]>;
  lists: () => Promise<{ title: string; ids: string[]; numbers: (number | null)[] }[]>;
}) => Promise<void>) {
  const db = new SqliteD1();
  const objects = Object.fromEntries(Object.entries(videos).map(([id, v], i) => [id, videoFixture({
    id, channelId: CHANNEL, userId: 'creator', createdAt: new Date(Date.UTC(2025, 0, i + 1)).toISOString(), duration: 10 * MINUTE, ...v,
  })]));
  const env = {
    ENVIRONMENT: 'test', SEARCH_DB: db, ADMIN_JOBS_QUEUE: new JobsQueue(), videos: new MemoryBucket(objects),
    playlists: new MemoryBucket({ pl: { id: 'pl', channelId: CHANNEL, title: 'مختارات', videos: held } }),
    channels: new MemoryBucket({ [CHANNEL]: { id: CHANNEL, userId: 'creator', name: 'Copies' } }),
  };
  try {
    let at = 1;
    for (const id of Object.keys(videos)) {
      await db.prepare(`INSERT INTO content_ownership (kind, id, owner_id, channel_id, created_at) VALUES ('video', ?, 'creator', ?, ?)`).bind(id, CHANNEL, at++).run();
    }
    await db.prepare(`INSERT INTO content_ownership (kind, id, owner_id, channel_id) VALUES ('channel', ?, 'creator', ?)`).bind(CHANNEL, CHANNEL).run();
    await db.prepare(`INSERT INTO content_ownership (kind, id, owner_id, channel_id) VALUES ('playlist', 'pl', 'creator', ?)`).bind(CHANNEL).run();
    await queueSuggestScan(env as never, CHANNEL, 'creator', 'k1');
    await drainJobs(env as never);
    const app = buildApp((r) => r.route('/api/playlist-suggestions', playlistSuggestionsRouter), { userId: 'creator' });
    const get = async <T>(path: string) => {
      const response = await app.request(`/api/playlist-suggestions${path}`, {}, env as never);
      assert.equal(response.status, 200, path);
      return (await response.json() as { data: T }).data;
    };
    await run({
      picker: async (seed = [], limit = 12) => {
        const { items } = await get<{ items: Item[] }>(`/videos?channelId=${CHANNEL}&playlistId=pl&limit=${limit}${seed.length ? '&seed=' + seed.join(',') : ''}`);
        assert.equal(new Set(items.map((i) => i.video.id)).size, items.length, 'no id comes twice');
        return items;
      },
      lists: async () => {
        const { items } = await get<{ items: { id: string; title: string }[] }>(`?channelId=${CHANNEL}`);
        return Promise.all(items.map(async ({ id, title }) => {
          const { members } = await get<{ members: { id: string; number: number | null }[] }>(`/${id}?channelId=${CHANNEL}`);
          return { title, ids: members.map((m) => m.id), numbers: members.map((m) => m.number) };
        }));
      },
    });
  } finally {
    db.db.close();
  }
}

const brief = (items: Item[]) => items.map((i) => [i.video.id, i.reason, i.number]);

test('the owner’s case: an episode uploaded twice is suggested once, and ticking it brings its other copy nowhere', async () => {
  const videos = {
    e1: { title: season4(1) }, e2: { title: season4(2) }, e3: { title: season4(3) }, e4: { title: season4(4) },
    // Uploaded again: another separator, spacing and digits, a second longer
    again3: { title: 'ويبقى الأثر ٤ |  ٣. رحلة رفاعة الطهطاوي إلى باريس | محمد إلهامى', duration: 10 * MINUTE + 1 },
  };
  await channel(videos, ['e1', 'e2'], async ({ picker }) => {
    assert.deepEqual(brief(await picker()), [['e3', 'next_in_series', 3], ['e4', 'next_in_series', 4]]);
    // Whichever copy is ticked (the other one from the channel's list), neither comes back, not as related either
    for (const ticked of ['e3', 'again3']) assert.deepEqual(brief(await picker([ticked])), [['e4', 'next_in_series', 4]]);
  });
});

test('a copy of a video the playlist already has is not suggested for it', async () => {
  const videos = { e1: { title: season4(1) }, e2: { title: season4(2) }, e3: { title: season4(3) }, again1: { title: season4(1) }, again2: { title: season4(2) } };
  for (const held of [['e1', 'e2'], ['again1', 'e2']]) {
    await channel(videos, held, async ({ picker }) => assert.deepEqual(brief(await picker()), [['e3', 'next_in_series', 3]]));
  }
});

test('different videos that share a series and a number stay: a clip, another name, another season', async () => {
  const videos = {
    e1: { title: season4(1), duration: 40 * MINUTE }, e2: { title: season4(2), duration: 40 * MINUTE },
    clip2: { title: season4(2), duration: 5 * MINUTE }, other2: { title: season4(2, 'لقاء مفتوح'), duration: 40 * MINUTE },
    s5: { title: season4(2).replace('4', '5'), duration: 40 * MINUTE },
  };
  await channel(videos, ['e1'], async ({ picker }) => {
    const items = await picker();
    assert.deepEqual(brief(items.filter((i) => i.reason !== 'related')), [['e2', 'next_in_series', 2], ['clip2', 'next_in_series', 2], ['other2', 'next_in_series', 2]]);
    assert.ok(items.some((i) => i.video.id === 's5'));
  });
});

test('copies don’t use up the row: twelve different videos are still suggested', async () => {
  const videos = Object.fromEntries(Array.from({ length: 15 }, (_, i) => i + 1).flatMap((n) => ['a', 'b'].map((copy) => [copy + n, { title: season4(n, 'لقاء ' + 'ابتثجحخدذرزسشصض'[n - 1]) }])));
  await channel(videos, ['a1'], async ({ picker }) => {
    assert.deepEqual((await picker()).map((i) => i.video.id), Array.from({ length: 12 }, (_, i) => `a${i + 2}`));
  });
});

test('a suggested playlist lists an episode once, and a series uploaded twice is still that series', async () => {
  const battles = (n: number) => `غزوات النبي ｜ ${n}. ${EPISODES[n - 1]} ｜ محمد إلهامي`;
  const twice = (title: (n: number) => string, id: string) => Object.fromEntries(['', 'again'].flatMap((copy) => [1, 2, 3, 4, 5].map((n) => [id + copy + n, { title: title(n) }])));
  await channel({ ...twice(season4, 's'), ...twice(battles, 'b') }, [], async ({ lists }) => {
    assert.deepEqual((await lists()).sort((a, b) => (a.title < b.title ? -1 : 1)), [
      { title: 'غزوات النبي', ids: ['b1', 'b2', 'b3', 'b4', 'b5'], numbers: [1, 2, 3, 4, 5] },
      { title: 'ويبقى الأثر 4', ids: ['s1', 's2', 's3', 's4', 's5'], numbers: [1, 2, 3, 4, 5] },
    ]);
  });
});

test('a playlist that holds the other copies already covers the suggestion', async () => {
  const videos = Object.fromEntries(['', 'again'].flatMap((copy) => [1, 2, 3, 4].map((n) => ['s' + copy + n, { title: season4(n) }])));
  await channel(videos, ['sagain1', 'sagain2', 'sagain3', 'sagain4'], async ({ lists }) => assert.deepEqual(await lists(), []));
});

test('one series written two ways is one suggestion, not two of one name', async () => {
  const videos = Object.fromEntries([
    ...[1, 2, 3].map((n) => [`a${n}`, { title: `غزوات النبي ｜ ${n}. ${EPISODES[n - 1]}` }]),
    ...[4, 5, 6].map((n) => [`b${n}`, { title: `غزوات النبي ${n}` }]),
  ]);
  await channel(videos, [], async ({ lists }) => {
    assert.deepEqual(await lists(), [{ title: 'غزوات النبي', ids: ['a1', 'a2', 'a3', 'b4', 'b5', 'b6'], numbers: [1, 2, 3, 4, 5, 6] }]);
  });
});

test('two different series of one name get names that tell them apart', () => {
  const named = (key: string, title: string, ids: string[], nums: (number | null)[], kind: 'series' | 'topic' = 'series'): NamedGroup => ({
    group: { key, kind, members: ids.map((videoId, i) => ({ videoId, num: nums[i] })) }, titles: { title, titleEn: null, titleAr: title },
  });
  const list = [
    named('1', 'غزوات النبي', ['a', 'b', 'c'], [1, 2, 3]), named('2', 'غزوات النبى', ['d', 'e', 'f'], [1, 2, 3]), named('3', 'غزوات النبي', ['g', 'h', 'i'], [1, 2, 3]),
    // A real season 3 keeps its name, so no other gets it
    named('4', 'غزوات النبي 3', ['j', 'k', 'l'], [1, 2, 3]), named('5', 'غزوات النبي', ['n', 'm'], [null, null], 'topic'),
  ];
  const out = oneNameEach(list, new Map([['m', 1], ['n', 2]]));
  assert.deepEqual(out.map((o) => o.titles.titleAr), ['غزوات النبي', 'غزوات النبى (٢)', 'غزوات النبي (٤)', 'غزوات النبي 3']);
  assert.deepEqual(out[0].group.members.map((m) => m.videoId), ['a', 'b', 'c', 'm', 'n']);
});

// --- What counts as a copy ---------------------------------------------------------------------------

const source = (id: string, title: string, extra: Partial<CopySource> = {}): CopySource => ({
  id, title, titleEn: null, titleAr: null, durationSeconds: 600, isShort: false, listed: true, createdAt: 0, ...extra,
});
const copies = (a: Partial<CopySource> & { title: string }, b: Partial<CopySource> & { title: string }) =>
  findCopies([source('a', a.title, a), source('b', b.title, b)]).size === 1;

test('copies: the same words and numbers, whatever the separators, the order of the parts, the script of the digits', () => {
  const title = season4(3);
  assert.ok(copies({ title }, { title: title.replaceAll(' ｜ ', '|') }));
  assert.ok(copies({ title }, { title: 'محمد إلهامي - ويبقى الأثر ٤ - ٣. رحلة رفاعة الطهطاوي إلى باريس' }));
  // A small slip in the spelling needs the same length to the second
  const slip = title.replace('الطهطاوي', 'الطهطاى');
  assert.ok(copies({ title }, { title: slip }));
  assert.ok(!copies({ title }, { title: slip, durationSeconds: 605 }));
  // An unknown length says nothing against it
  assert.ok(copies({ title }, { title, durationSeconds: null }));
});

test('not copies: another number, length or format, or a title that differs in one of the languages', () => {
  assert.ok(!copies({ title: season4(3) }, { title: season4(13, EPISODES[2]) }));
  assert.ok(!copies({ title: 'فلسطين في دقيقة (٥٥) ｜ غزة ｜ اليوم ٣٣١' }, { title: 'فلسطين في دقيقة (٥٥) ｜ غزة ｜ اليوم ٣٣٢' }));
  assert.ok(!copies({ title: season4(3) }, { title: season4(3), durationSeconds: 300 }));
  assert.ok(!copies({ title: season4(3) }, { title: season4(3), durationSeconds: null, isShort: true }));
  const en = 'Weekly lesson';
  assert.ok(!copies({ title: en, titleAr: 'درس الفقه' }, { title: en, titleAr: 'درس السيرة' }));
  assert.ok(copies({ title: en, titleAr: 'درس الفقه' }, { title: en }));
  // One title in the main field, one in its own language's
  assert.ok(copies({ title: 'درس الفقه' }, { title: en, titleAr: 'درس الفقه' }));
  assert.ok(!copies({ title: '12' }, { title: '12' }), 'a bare number names nothing');
});

test('the copy offered: one already held, else a public one, else the first uploaded, in any order of reading', () => {
  const list = [source('new', 'درس 1', { createdAt: 3 }), source('old', 'درس 1', { createdAt: 1, listed: false }), source('mid', 'درس 1', { createdAt: 2 })];
  for (const order of [list, [...list].reverse()]) {
    assert.deepEqual([...findCopies(order)].sort(), [['new', 'mid'], ['old', 'mid']]);
    assert.deepEqual([...findCopies(order, new Set(['new']))].sort(), [['mid', 'new'], ['old', 'new']]);
  }
  const ranked = [{ videoId: 'new', n: 1 }, { videoId: 'x', n: 2 }, { videoId: 'mid', n: 3 }];
  assert.deepEqual(withoutCopies(ranked, findCopies(list), new Set()), [{ videoId: 'mid', n: 1 }, { videoId: 'x', n: 2 }]);
  assert.deepEqual(withoutCopies(ranked, findCopies(list, new Set(['new'])), new Set(['new'])), [{ videoId: 'x', n: 2 }]);
});

test('a channel of thousands is read in well under a second', () => {
  const many = Array.from({ length: 10_000 }, (_, i) => source(`v${i}`, `مقطع رقم ${i % 5000} ｜ قناة`, { durationSeconds: 60, createdAt: i }));
  const start = performance.now();
  assert.equal(findCopies(many).size, 5000);
  assert.ok(performance.now() - start < 3000);
});
