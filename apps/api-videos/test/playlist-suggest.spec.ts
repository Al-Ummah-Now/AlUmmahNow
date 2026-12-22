import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLAYLIST_SUGGEST_SCAN, suggestionTitlesByScript, type SearchDb } from '@al-ummah/shared-types';
import {
  numberWordsToDigits, playlistNameText, seasonText, segmentKeys, segmentSeriesKeys, seriesKeys, tagKey, titlePartsWithSeparators, titleWithoutNumber, videoKeys,
} from '../src/lib/playlistSuggest/keys';
import { buildGroups, draftTitles, rankSuggestedVideos, type KeyRow } from '../src/lib/playlistSuggest/group';
import {
  indexSuggestVideo, onSuggestChannelChanged, onSuggestPlaylistWritten, onSuggestVideoRemoved, onSuggestVideoWritten, SUGGEST_SYSTEM_ACTOR,
  withPlaylistNames,
} from '../src/lib/playlistSuggest/store';
import { groupChannel, INDEX_WAIT_SECONDS, queueSuggestScan, runPlaylistSuggestScanStep } from '../src/lib/playlistSuggest/scan-job';
import { normalizeTitle } from '../src/lib/series';
import playlistSuggestionsRouter from '../src/routers/playlist-suggestions.router';
import { buildApp, drainJobs, JobsQueue, MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const series = (title: string) => seriesKeys(title).map((k) => [k.key, k.num]);

test('a series key leaves one number open and compares numbers as integers in every script', () => {
  assert.deepEqual(series('Lesson 01 - Fiqh'), [['s:lesson # fiqh', 1]]);
  assert.deepEqual(series('الدرس ١٢'), [['s:درس #', 12]]);
  assert.deepEqual(series('الدرس 12'), series('درس ۱۲'));
  // Two numbers: one key per position
  assert.deepEqual(series('Part 2 – 2024'), [['s:part # 2024', 2], ['s:part 2 #', 2024]]);
  // A number on its own is not a series name; codes are not lesson numbers
  assert.deepEqual(series('12'), []);
  assert.deepEqual(series('Lesson 123456'), []);
});

test('number words count as numbers (Arabic ordinals, English ordinals, cardinals after a series word)', () => {
  assert.equal(numberWordsToDigits(normalizeTitle('الحلقة الأولى')), 'الحلقة 1');
  assert.equal(numberWordsToDigits(normalizeTitle('الحلقة الثالثة عشرة')), 'الحلقة 13');
  assert.equal(numberWordsToDigits(normalizeTitle('المجلس العشرون')), 'المجلس 20');
  assert.equal(numberWordsToDigits(normalizeTitle('The Third Lesson')), 'the 3 lesson');
  assert.equal(numberWordsToDigits(normalizeTitle('Part One')), 'part 1');
  // "One" alone is a word, not a number
  assert.equal(numberWordsToDigits(normalizeTitle('One Ummah')), 'one ummah');
  assert.deepEqual(series('الحلقة الثانية'), series('الحلقة ٢').map(([k]) => [k, 2]));
});

test('segments and tags become topic keys; bare hyphens inside names do not split', () => {
  // Two named parts also give the title's season (D17)
  assert.deepEqual(segmentKeys('Tafsir Al-Kahf | Sheikh Ahmad Ali').map((k) => k.key), ['t:tafsir al kahf', 't:sheikh ahmad ali', 't:tafsir al kahf | sheikh ahmad ali']);
  assert.deepEqual(segmentKeys('Tafsir Al-Kahf'), []);
  assert.deepEqual(segmentKeys('شرح الأربعين النووية – الحديث ٣').map((k) => k.key), ['t:شرح اربعين نووية']);
  assert.equal(tagKey('Seerah')?.key, 'g:seerah');
  assert.equal(tagKey('ab'), null);
});

test('a video’s keys come from every title language and its tags, once', () => {
  const keys = videoKeys({ titles: ['Lesson 3', 'Lesson 3', 'الدرس ٣'], tags: ['Fiqh', 'fiqh'] });
  assert.deepEqual(keys.map((k) => k.key).sort(), ['g:fiqh', 's:lesson #', 's:درس #']);
});

test('the title draft drops the series number, in digits or words', () => {
  assert.equal(titleWithoutNumber('Lesson 1 – Fiqh of Salah', 1), 'Fiqh of Salah');
  assert.equal(titleWithoutNumber('شرح الأربعين - الدرس ١', 1), 'شرح الأربعين');
  assert.equal(titleWithoutNumber('الحلقة الأولى: الطهارة', 1), 'الطهارة');
  assert.equal(titleWithoutNumber('Fiqh of Purification — Lesson 12', 12), 'Fiqh of Purification');
  // Only the numbering word goes, and only when a name with letters is left
  assert.equal(titleWithoutNumber('Part 2 – 2024', 2), 'Part – 2024');
  assert.equal(titleWithoutNumber('Tafsir Lesson 3 of Surah Yasin', 3), 'Tafsir Lesson of Surah Yasin');
  assert.equal(titleWithoutNumber('Lesson 4', 4), 'Lesson');
});

const row = (key: string, videoId: string, num: number | null, createdAt = 0): KeyRow => ({ key, videoId, num, createdAt });

test('a series needs three videos with three numbers, is ordered by number, and wins over topics', () => {
  const rows = [
    row('s:lesson #', 'c', 3, 1), row('s:lesson #', 'a', 1, 3), row('s:lesson #', 'b', 2, 2),
    row('s:intro #', 'x', 1), row('s:intro #', 'y', 11),
    row('g:fiqh', 'a', null, 3), row('g:fiqh', 'b', null, 2), row('g:fiqh', 'c', null, 1), row('g:fiqh', 'd', null, 4),
  ];
  const groups = buildGroups(rows, 20);
  assert.deepEqual(groups.map((g) => [g.key, g.members.map((m) => m.videoId)]), [['s:lesson #', ['a', 'b', 'c']]]);
  // Two different numbers are not three: a re-upload pair never makes a series
  assert.deepEqual(buildGroups([row('s:a #', '1', 1), row('s:a #', '2', 1), row('s:a #', '3', 2)], 20), []);
});

test('a topic on most of the channel is branding; one playlist covering a group hides it', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'].map((id, i) => row('t:my channel', id, null, i));
  assert.deepEqual(buildGroups(rows, 6), []);
  assert.equal(buildGroups(rows, 20).length, 1);
  const lesson = ['a', 'b', 'c', 'd', 'e'].map((id, i) => row('s:lesson #', id, i + 1));
  const covered = new Map(['a', 'b', 'c', 'd'].map((id) => [id, ['pl-1']]));
  assert.deepEqual(buildGroups(lesson, 20, covered), []);
  const partly = new Map(['a', 'b'].map((id) => [id, ['pl-1']]));
  assert.equal(buildGroups(lesson, 20, partly).length, 1);
});

test('draft titles: series without the number, topics from the shared part', () => {
  const [group] = buildGroups([1, 2, 3].map((n) => row('s:lesson #', `v${n}`, n)), 20);
  assert.deepEqual(draftTitles(group, { title: 'Lesson 1', titleEn: 'Lesson 1', titleAr: 'الدرس ١' }), { title: 'Lesson', titleEn: 'Lesson', titleAr: 'الدرس' });
  const [topic] = buildGroups(['a', 'b', 'c'].map((id) => row('t:tafsir al kahf', id, null)), 20);
  assert.equal(draftTitles(topic, { title: 'Tafsir Al-Kahf | Part 3', titleEn: null, titleAr: null }).title, 'Tafsir Al-Kahf');
});

test('suggested videos: next numbers, then gaps, then related; never what is already in', () => {
  const channel = [
    ...[1, 2, 3, 4, 5].map((n) => row('s:lesson #', `l${n}`, n, n)),
    row('g:fiqh', 'l1', null, 1), row('g:fiqh', 'other', null, 9), row('g:fiqh', 'older', null, 0),
  ];
  const own = [row('s:lesson #', 'l1', 1), row('s:lesson #', 'l3', 3), row('g:fiqh', 'l1', null)];
  const ranked = rankSuggestedVideos(own, channel, new Set(['l1', 'l3']), 12);
  assert.deepEqual(ranked.map((r) => [r.videoId, r.reason]), [
    ['l4', 'next_in_series'], ['l5', 'next_in_series'], ['l2', 'missing_in_series'], ['other', 'related'], ['older', 'related'],
  ]);
  assert.equal(rankSuggestedVideos(own, channel, new Set(['l1', 'l3']), 2).length, 2);
});

// --- Seasons and series parts (D17, D18, owner 2026-12-15) -------------------------------------------

/** The owner's three season playlists, as written (U+FF5C between the parts, ﷺ kept). */
const SEASON_PLAYLISTS = [
  'أبجديات الثقافة ｜ النبي ﷺ في مكة',
  'أبجديات الثقافة ｜ السيرة النبوية',
  'أبجديات الثقافة ｜ الخلفاء الراشدون',
];

/** The owner's ten videos of one channel (2026-12-15), as written, numbered 1–10 as in the report. */
const OWNER_TEN = [
  'أبجديات الثقافة للجيل ｜ البخاري ｜ شخصيات وقدوات ٢',
  'أبجديات الثقافة للجيل ｜ الزبير بن العوام ｜ شخصيات وقدوات ٥',
  'أبجديات الثقافة للجيل ｜ العلوم الإسلامية (١) ｜ نظرة عامة',
  'أبجديات الثقافة للجيل｜ سعد بن معاذ ｜ شخصيات وقدوات ٤',
  'أبجديات الثقافة للجيل ｜ شخصيات ٠١ ｜ المهاجرون والأنصار ｜ أحمد السيد',
  'أبجديات الثقافة للجيل ｜ شخصيات ٠٢ ｜ سعد بن أبي وقاص ｜ أحمد السيد',
  'أبجديات الثقافة للجيل ｜ شخصيات ٠٣ ｜ سعيد بن المسيب ｜ أحمد السيد',
  'أبجديات الثقافة للجيل ｜ شخصيات ٠٤ ｜ زين العابدين علي بن الحسين ｜ أحمد السيد',
  'أبجديات الثقافة للجيل ｜ شخصيات ٠٥ ｜ الإمام الزهري ｜ أحمد السيد',
  'أبجديات الثقافة للجيل ｜ عبد الله بن المبارك ｜ شخصيات وقدوات ١',
];

/** Key rows of titles, as the index stores them (video id → its titles). */
function rowsOf(titles: Record<string, string>): KeyRow[] {
  return Object.entries(titles).flatMap(([id, title], i) => videoKeys({ titles: [title] }).map((k) => row(k.key, id, k.num, i)));
}

test('｜ and the other separators split titles with or without spaces; a season is the first two named parts', () => {
  for (const sep of ['｜', ' ｜ ', '|', ' | ', '│', ' - ', ' – ', ' — ', ': ', ' «']) {
    assert.equal(seasonText(`أبجديات الثقافة${sep}السيرة النبوية`), 'ابجديات ثقافة | سيرة نبوية', JSON.stringify(sep));
  }
  assert.equal(seasonText('أبجديات الثقافة ｜ النبي ﷺ في مكة'), 'ابجديات ثقافة | نبي صلي له عليه وسلم في مكة');
  assert.equal(seasonText('Tafsir Al-Kahf'), null);
  // A playlist's title names its season, or its whole title
  assert.equal(playlistNameText('أبجديات الثقافة ｜ السيرة النبوية'), 'ابجديات ثقافة | سيرة نبوية');
  assert.equal(playlistNameText('Tafsir Al-Kahf'), 'tafsir al kahf');
  assert.deepEqual(titlePartsWithSeparators('أبجديات الثقافة للجيل｜ سعد بن معاذ ｜ شخصيات وقدوات ٤'), [
    { text: 'أبجديات الثقافة للجيل', after: '｜ ' }, { text: 'سعد بن معاذ', after: ' ｜ ' }, { text: 'شخصيات وقدوات ٤', after: '' },
  ]);
});

test('a numbered part gives a series key with the series part, skipping the parts between; numbers in (), ٠١ and words count', () => {
  const keys = (t: string) => segmentSeriesKeys(t).map((k) => [k.key, k.num]);
  assert.deepEqual(keys(OWNER_TEN[0]), [['s:ابجديات ثقافة للجيل | شخصيات وقدوات #', 2]]);
  assert.deepEqual(keys(OWNER_TEN[3]), [['s:ابجديات ثقافة للجيل | شخصيات وقدوات #', 4]]);
  assert.deepEqual(keys(OWNER_TEN[4]), [['s:ابجديات ثقافة للجيل | شخصيات #', 1]]);
  assert.deepEqual(keys(OWNER_TEN[2]), [['s:ابجديات ثقافة للجيل | علوم اسلامية #', 1]]);
  assert.deepEqual(keys('أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة الثالثة'), [['s:ابجديات ثقافة | حلقة #', 3]]);
  assert.deepEqual(keys('Lesson 3'), []);
});

test('seasons: three season playlists exist, so their videos never merge into one «أبجديات الثقافة» suggestion; a new season is its own', () => {
  const titles: Record<string, string> = {
    // In their seasons' playlists
    m1: 'أبجديات الثقافة ｜ النبي ﷺ في مكة ｜ الحلقة ١', m2: 'أبجديات الثقافة ｜ النبي ﷺ في مكة ｜ الحلقة ٢', m3: 'أبجديات الثقافة ｜ النبي ﷺ في مكة ｜ الحلقة ٣',
    s1: 'أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة ١', s2: 'أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة ٢',
    // Not added to their season's playlist yet
    s3: 'أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة ٣', s4: 'أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة ٤', s5: 'أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة ٥',
    k1: 'أبجديات الثقافة ｜ الخلفاء الراشدون ١', k2: 'أبجديات الثقافة ｜ الخلفاء الراشدون ٢', k3: 'أبجديات الثقافة ｜ الخلفاء الراشدون ٣',
    // A season with no playlist yet, its parts unnumbered
    q1: 'أبجديات الثقافة ｜ قصص القرآن ｜ يوسف', q2: 'أبجديات الثقافة ｜ قصص القرآن ｜ موسى', q3: 'أبجديات الثقافة ｜ قصص القرآن ｜ نوح',
  };
  const playlists: Record<string, string[]> = { 'pl-m': ['m1', 'm2', 'm3'], 'pl-s': ['s1', 's2'], 'pl-k': ['k1', 'k2'] };
  const memberships = new Map<string, string[]>();
  for (const [pl, ids] of Object.entries(playlists)) for (const id of ids) memberships.set(id, [...(memberships.get(id) ?? []), pl]);
  const groups = buildGroups(rowsOf(titles), 40, memberships, SEASON_PLAYLISTS);
  // No umbrella group, nothing for the seasons that have their playlist (s3–s5 are «… ｜ السيرة النبوية»'s: the
  // picker suggests them for that playlist), and the new season with its full name
  assert.deepEqual(groups.map((g) => [g.key, g.members.map((m) => m.videoId)]), [['t:ابجديات ثقافة | قصص قران', ['q1', 'q2', 'q3']]]);
  assert.equal(draftTitles(groups[0], { title: titles.q1, titleEn: null, titleAr: null }).titleAr, 'أبجديات الثقافة ｜ قصص القرآن');

  // With no playlists at all, each season is its own series, named in full, ﷺ kept
  const fresh = buildGroups(rowsOf(titles), 40);
  const named = fresh.map((g) => draftTitles(g, { title: titles[g.members[0].videoId], titleEn: null, titleAr: null }).title);
  assert.deepEqual(named.sort(), [
    'أبجديات الثقافة ｜ الخلفاء الراشدون', 'أبجديات الثقافة ｜ السيرة النبوية', 'أبجديات الثقافة ｜ النبي ﷺ في مكة', 'أبجديات الثقافة ｜ قصص القرآن',
  ].sort());
  assert.ok(fresh.every((g) => g.key !== 't:ابجديات ثقافة'));
});

test('the owner’s ten videos: two series by their numbered part, in number order, with a gap kept; the umbrella is no group', () => {
  const titles = Object.fromEntries(OWNER_TEN.map((t, i) => [`v${i + 1}`, t]));
  const other = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}`, `Talk ${String.fromCharCode(65 + i)}${String.fromCharCode(97 + i)}`]));
  const groups = buildGroups(rowsOf({ ...titles, ...other }), 30);
  const seen = groups.map((g) => [g.key, g.members.map((m) => `${m.videoId}:${m.num}`),
    draftTitles(g, { title: titles[g.members[0].videoId], titleEn: null, titleAr: null })]);
  assert.deepEqual(seen, [
    ['s:ابجديات ثقافة للجيل | شخصيات #', ['v5:1', 'v6:2', 'v7:3', 'v8:4', 'v9:5'],
      { title: 'أبجديات الثقافة للجيل ｜ شخصيات', titleEn: null, titleAr: 'أبجديات الثقافة للجيل ｜ شخصيات' }],
    ['s:ابجديات ثقافة للجيل | شخصيات وقدوات #', ['v10:1', 'v1:2', 'v4:4', 'v2:5'],
      { title: 'أبجديات الثقافة للجيل ｜ شخصيات وقدوات', titleEn: null, titleAr: 'أبجديات الثقافة للجيل ｜ شخصيات وقدوات' }],
  ]);
  // On a channel of just these ten, the shared prefix is the channel's brand: still no umbrella group
  assert.ok(buildGroups(rowsOf(titles), 10).every((g) => !g.key.startsWith('t:')));
  // A playlist already named for one series takes it; the other is still suggested
  const left = buildGroups(rowsOf({ ...titles, ...other }), 30, new Map(), ['أبجديات الثقافة للجيل ｜ شخصيات وقدوات']);
  assert.deepEqual(left.map((g) => g.key), ['s:ابجديات ثقافة للجيل | شخصيات #']);
});

test('draft names go to the field of their script: Arabic-only, English-only and bilingual series', () => {
  const [group] = buildGroups([1, 2, 3].map((n) => row('s:lesson #', `v${n}`, n)), 20);
  // Arabic-only video: the main title is Arabic, no translations
  assert.deepEqual(draftTitles(group, { title: 'الدرس ١', titleEn: null, titleAr: null }), { title: 'الدرس', titleEn: null, titleAr: 'الدرس' });
  // English-only
  assert.deepEqual(draftTitles(group, { title: 'Lesson 1', titleEn: null, titleAr: null }), { title: 'Lesson', titleEn: 'Lesson', titleAr: null });
  // Bilingual: each stays
  assert.deepEqual(draftTitles(group, { title: 'Lesson 1', titleEn: 'Lesson 1', titleAr: 'الدرس ١' }), { title: 'Lesson', titleEn: 'Lesson', titleAr: 'الدرس' });
  // Arabic stored in the English translation moves to the Arabic field
  assert.deepEqual(suggestionTitlesByScript({ title: 'الدرس', titleEn: 'الدرس', titleAr: null }), { en: '', ar: 'الدرس' });
  assert.deepEqual(suggestionTitlesByScript({ title: 'Fiqh', titleEn: null, titleAr: 'الفقه' }), { en: 'Fiqh', ar: 'الفقه' });
});

function scanEnv() {
  const db = new SqliteD1();
  const channelId = 'ch-pls';
  const videos: Record<string, unknown> = {};
  const add = (id: string, title: string, extra: Record<string, unknown> = {}) => {
    videos[id] = videoFixture({ id, title, channelId, userId: 'creator', createdAt: `2026-01-0${Object.keys(videos).length + 1}T00:00:00.000Z`, ...extra });
  };
  add('v1', 'Lesson 1 – Fiqh', { titleLocalized: { ar: 'الدرس ١ - الفقه' } });
  add('v2', 'Lesson 2 – Fiqh');
  add('v3', 'Lesson 3 – Fiqh', { isPublic: false });
  add('v4', 'Lesson 4 – Fiqh', { isDeleted: true });
  add('v5', 'Unrelated talk');
  const env = {
    ENVIRONMENT: 'test', SEARCH_DB: db, ADMIN_JOBS_QUEUE: new JobsQueue(),
    videos: new MemoryBucket(videos), playlists: new MemoryBucket({}),
    channels: new MemoryBucket({ [channelId]: { id: channelId, userId: 'creator', name: 'Channel' } }),
  };
  return { db, env, channelId, videos };
}

async function seedOwnership(db: SqliteD1, channelId: string, ids: string[]) {
  let at = 1;
  for (const id of ids) {
    await db.prepare(`INSERT INTO content_ownership (kind, id, owner_id, channel_id, created_at) VALUES ('video', ?, 'creator', ?, ?)`)
      .bind(id, channelId, at++).run();
  }
  await db.prepare(`INSERT INTO content_ownership (kind, id, owner_id, channel_id) VALUES ('channel', ?, 'creator', ?)`).bind(channelId, channelId).run();
}

test('on an incomplete playlist index the scan waits seconds for the rebuild it queued, not minutes', async () => {
  const { db, env, channelId } = scanEnv();
  try {
    // No ownership marker: the playlist index is still being built (a fresh environment)
    const outcome = await runPlaylistSuggestScanStep(env as never, { params: { channelId, phase: 'playlists' }, actorId: 'creator' } as never);
    assert.ok('delaySeconds' in outcome && 'params' in outcome);
    assert.equal(outcome.delaySeconds, INDEX_WAIT_SECONDS);
    assert.ok(INDEX_WAIT_SECONDS <= 30);
    assert.equal(outcome.params.phase, 'playlists');
  } finally {
    db.close?.();
  }
});

test('the scan job backfills keys, groups the channel and the routes list, show, dismiss and restore', async () => {
  const { db, env, channelId } = scanEnv();
  try {
    await seedOwnership(db, channelId, ['v1', 'v2', 'v3', 'v4', 'v5']);
    await queueSuggestScan(env as never, channelId, 'creator', 'k1');
    await drainJobs(env as never);
    const groups = await db.prepare('SELECT kind, title, title_ar, member_ids FROM playlist_suggest_groups').all<Record<string, string>>();
    assert.deepEqual(groups.results.map((g) => [g.kind, g.title, JSON.parse(g.member_ids)]), [['series', 'Fiqh', ['v1', 'v2', 'v3']]]);
    assert.equal(groups.results[0].title_ar, 'الفقه');

    const app = buildApp((r) => r.route('/api/playlist-suggestions', playlistSuggestionsRouter), { userId: 'creator' });
    const get = async (path: string) => app.request(path, {}, env as never);
    const list = await (await get(`/api/playlist-suggestions?channelId=${channelId}`)).json() as { data: { items: Array<{ id: string; revision: string; memberCount: number; numbers: unknown; previews: unknown[] }>; lastScannedAt: string | null } };
    assert.equal(list.data.items.length, 1);
    const [item] = list.data.items;
    assert.deepEqual([item.memberCount, item.numbers, item.previews.length], [3, { first: 1, last: 3 }, 3]);
    assert.ok(list.data.lastScannedAt);

    const detail = await (await get(`/api/playlist-suggestions/${item.id}?channelId=${channelId}`)).json() as { data: { members: Array<{ id: string; number: number; visibility: string }> } };
    assert.deepEqual(detail.data.members.map((m) => [m.id, m.number, m.visibility]), [['v1', 1, 'public'], ['v2', 2, 'public'], ['v3', 3, 'private']]);

    const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env as never);
    assert.equal((await post(`/api/playlist-suggestions/${item.id}/dismiss`, { channelId, revision: 'old' })).status, 409);
    assert.equal((await post(`/api/playlist-suggestions/${item.id}/dismiss`, { channelId, revision: item.revision })).status, 200);
    const open = await (await get(`/api/playlist-suggestions?channelId=${channelId}`)).json() as { data: { items: unknown[] } };
    assert.equal(open.data.items.length, 0);
    // Dismissals survive a rescan
    await queueSuggestScan(env as never, channelId, 'creator', 'k2');
    await drainJobs(env as never);
    const dismissed = await (await get(`/api/playlist-suggestions?channelId=${channelId}&status=dismissed`)).json() as { data: { items: Array<{ dismissed: boolean }> } };
    assert.deepEqual(dismissed.data.items.map((i) => i.dismissed), [true]);
    assert.equal((await post(`/api/playlist-suggestions/${item.id}/restore`, { channelId })).status, 200);
    const back = await (await get(`/api/playlist-suggestions?channelId=${channelId}`)).json() as { data: { items: unknown[] } };
    assert.equal(back.data.items.length, 1);

    const videos = await (await get(`/api/playlist-suggestions/videos?channelId=${channelId}&seed=v1`)).json() as { data: { items: Array<{ video: { id: string }; reason: string }> } };
    assert.deepEqual(videos.data.items.map((i) => [i.video.id, i.reason]), [['v2', 'next_in_series'], ['v3', 'next_in_series']]);
  } finally {
    db.db.close();
  }
});

test('someone without playlist.manage gets not_found, and a video write regroups its channel', async () => {
  const { db, env, channelId, videos } = scanEnv();
  try {
    const app = buildApp((r) => r.route('/api/playlist-suggestions', playlistSuggestionsRouter), { userId: 'stranger' });
    const res = await app.request(`/api/playlist-suggestions?channelId=${channelId}`, {}, env as never);
    assert.equal(res.status, 404);

    for (const id of ['v1', 'v2', 'v3']) await onSuggestVideoWritten(env as never, videos[id]);
    const queued = env.ADMIN_JOBS_QUEUE.sent.length;
    assert.ok(queued >= 1, 'a regroup is queued');
    const job = await db.prepare('SELECT kind, params FROM admin_jobs').first<{ kind: string; params: string }>();
    assert.equal(job?.kind, PLAYLIST_SUGGEST_SCAN);
    assert.equal(JSON.parse(job!.params).phase, 'playlists');
    // The regroup waits out its batching window: Find suggestions starts a scan now instead of
    // handing back that waiting job (the 2026-12-15 Local E2E run sat on it for ten minutes)
    await seedOwnership(db, channelId, ['v1', 'v2', 'v3']);
    const owner = buildApp((r) => r.route('/api/playlist-suggestions', playlistSuggestionsRouter), { userId: 'creator' });
    const find = await owner.request('/api/playlist-suggestions/scans', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'find-1' }, body: JSON.stringify({ channelId }),
    }, env as never);
    assert.equal(find.status, 202);
    const found = await find.json() as { data: { id: string; status: string } };
    const regroup = await db.prepare("SELECT id FROM admin_jobs WHERE actor_id = 'playlist-suggest-system'").first<{ id: string }>();
    assert.notEqual(found.data.id, regroup?.id);
    assert.equal(found.data.status, 'queued');
    await drainJobs(env as never);
    const n = await db.prepare('SELECT COUNT(*) AS n FROM playlist_suggest_groups').first<{ n: number }>();
    assert.equal(n?.n, 1);
    // A deleted video's keys go on its next write
    assert.equal(await indexSuggestVideo(db as unknown as D1Database, { ...(videos.v1 as object), isDeleted: true } as never, 'v1'), true);
    const keys = await db.prepare("SELECT COUNT(*) AS n FROM playlist_suggest_keys WHERE video_id = 'v1'").first<{ n: number }>();
    assert.equal(keys?.n, 0);
  } finally {
    (db as unknown as { db: { close(): void } }).db.close();
  }
});

test('the switch off answers feature_off and the job parks', async () => {
  const { db, env, channelId } = scanEnv();
  try {
    const offEnv = { ...env, FEATURES_FORCE_OFF: 'playlistSuggestions' };
    const worker = (await import('../src/index')).default;
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    for (const locale of ['en', 'ar']) {
      const response = await worker.fetch(new Request(`https://videos.example/api/v1/playlist-suggestions?channelId=${channelId}`, { headers: { 'X-App-Locale': locale } }), offEnv as never, ctx as never);
      assert.equal(response.status, 404);
      const body = await response.json() as { code: string; feature: string };
      assert.deepEqual([body.code, body.feature], ['feature_off', 'playlistSuggestions']);
    }
    const { runPlaylistSuggestScanStep } = await import('../src/lib/playlistSuggest/scan-job');
    const outcome = await runPlaylistSuggestScanStep(offEnv as never, { params: { channelId }, actorId: 'creator' } as never);
    assert.equal((outcome as { done: boolean }).done, false);
    void (db as unknown as SearchDb);
  } finally {
    db.db.close();
  }
});

test('a member names the playlists it is in per language; one without names, gone or unreadable keeps its title', async () => {
  const playlists = new MemoryBucket({
    pl1: { id: 'pl1', title: 'Fiqh', titleLocalized: { en: 'Fiqh', ar: 'الفقه' } },
    pl2: { id: 'pl2', title: 'Seerah' },
  });
  const named = await withPlaylistNames({ playlists: playlists as never }, new Map([
    ['v1', [{ id: 'pl1', title: 'Fiqh' }, { id: 'pl2', title: 'Seerah' }]],
    ['v2', [{ id: 'gone', title: 'Old' }]],
  ]));
  assert.deepEqual(named.get('v1'), [{ id: 'pl1', title: 'Fiqh', titleLocalized: { en: 'Fiqh', ar: 'الفقه' } }, { id: 'pl2', title: 'Seerah' }]);
  assert.deepEqual(named.get('v2'), [{ id: 'gone', title: 'Old' }]);
});

test('rows follow deletes: a playlist\'s memberships, a removed video and a gone channel leave nothing behind', async () => {
  const { db, env, channelId } = scanEnv();
  try {
    await seedOwnership(db, channelId, ['v1', 'v2', 'v3', 'v4', 'v5']);
    await queueSuggestScan(env as never, channelId, 'creator', 'k1');
    await drainJobs(env as never);
    const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0;
    const listed = () => true;

    await onSuggestPlaylistWritten(env as never, 'pl1', { channelId, title: 'Fiqh', videos: ['v1', 'v2', 'v2'] }, listed);
    assert.equal(await count("SELECT COUNT(*) AS n FROM playlist_suggest_memberships WHERE playlist_id = 'pl1'"), 2);
    // Renamed and one video taken out: the rows follow
    await onSuggestPlaylistWritten(env as never, 'pl1', { channelId, title: 'Fiqh 2', videos: ['v2'] }, listed);
    assert.equal(await count("SELECT COUNT(*) AS n FROM playlist_suggest_memberships WHERE playlist_id = 'pl1' AND title = 'Fiqh 2'"), 1);
    // A system or hidden playlist counts for nothing; a deleted one (null) leaves no row
    await onSuggestPlaylistWritten(env as never, 'pl1', { channelId, title: 'Fiqh 2', videos: ['v2'], isHidden: true }, listed);
    assert.equal(await count("SELECT COUNT(*) AS n FROM playlist_suggest_memberships WHERE playlist_id = 'pl1'"), 0);
    await onSuggestPlaylistWritten(env as never, 'pl2', { channelId, title: 'Later', videos: ['v1'] }, () => false);
    assert.equal(await count("SELECT COUNT(*) AS n FROM playlist_suggest_memberships WHERE playlist_id = 'pl2'"), 0);
    await onSuggestPlaylistWritten(env as never, 'pl3', { channelId, title: 'Gone', videos: ['v1', 'v2'] }, listed);
    await onSuggestPlaylistWritten(env as never, 'pl3', null, listed);
    assert.equal(await count("SELECT COUNT(*) AS n FROM playlist_suggest_memberships WHERE playlist_id = 'pl3'"), 0);

    // A video deleted from the bucket takes its keys, row and memberships with it
    await onSuggestPlaylistWritten(env as never, 'pl4', { channelId, title: 'Keep', videos: ['v1', 'v2'] }, listed);
    assert.ok(await count("SELECT COUNT(*) AS n FROM playlist_suggest_keys WHERE video_id = 'v1'") > 0);
    await onSuggestVideoRemoved(env as never, 'v1');
    for (const table of ['playlist_suggest_keys', 'playlist_suggest_videos', 'playlist_suggest_memberships']) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE video_id = 'v1'`), 0, table);
    }
    assert.equal(await count("SELECT COUNT(*) AS n FROM playlist_suggest_memberships WHERE video_id = 'v2'"), 1);

    // A channel that is gone: its next scan step clears every table, decisions and state included
    await db.prepare(`INSERT INTO playlist_suggest_decisions (channel_id, group_key, state, playlist_id, actor_id, decided_at)
      VALUES (?, 'series:fiqh', 'dismissed', NULL, 'creator', ?)`).bind(channelId, new Date().toISOString()).run();
    await env.channels.delete(channelId);
    const { runPlaylistSuggestScanStep } = await import('../src/lib/playlistSuggest/scan-job');
    await runPlaylistSuggestScanStep(env as never, { params: { channelId }, actorId: 'creator' } as never);
    for (const table of ['playlist_suggest_keys', 'playlist_suggest_videos', 'playlist_suggest_memberships', 'playlist_suggest_groups',
      'playlist_suggest_decisions', 'playlist_suggest_state']) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId), 0, table);
    }
  } finally {
    db.db.close();
  }
});

/** A scanned channel with its one series group (v1–v3) in place. */
async function scannedChannel() {
  const ctx = scanEnv();
  await seedOwnership(ctx.db, ctx.channelId, ['v1', 'v2', 'v3', 'v4', 'v5']);
  await queueSuggestScan(ctx.env as never, ctx.channelId, 'creator', 'k1');
  await drainJobs(ctx.env as never);
  const count = async (sql: string, ...binds: unknown[]) => (await ctx.db.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0;
  assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_groups WHERE channel_id = ?', ctx.channelId), 1);
  return { ...ctx, count };
}

const SUGGEST_TABLES = ['playlist_suggest_keys', 'playlist_suggest_videos', 'playlist_suggest_memberships', 'playlist_suggest_groups',
  'playlist_suggest_decisions', 'playlist_suggest_state'];

test('a removed video takes the groups that list it at once, not at the regroup ten minutes later', async () => {
  const { db, env, channelId, count } = await scannedChannel();
  try {
    // Deleted from the bucket: the group goes in the same batch as the video's rows
    await onSuggestVideoRemoved(env as never, 'v2');
    assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_groups WHERE channel_id = ?', channelId), 0);
    // The regroup it queued is still waiting out its window
    assert.ok((await count("SELECT COUNT(*) AS n FROM admin_jobs WHERE status = 'queued' AND actor_id = ?", SUGGEST_SYSTEM_ACTOR)) >= 1);
  } finally {
    db.db.close();
  }
});

test('a video marked deleted (its next write) takes its groups at once too', async () => {
  const { db, channelId, count, videos } = await scannedChannel();
  try {
    assert.equal(await indexSuggestVideo(db as unknown as D1Database, { ...(videos.v3 as object), isDeleted: true } as never, 'v3'), true);
    assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_groups WHERE channel_id = ?', channelId), 0);
  } finally {
    db.db.close();
  }
});

test('a deleted channel clears its rows at once, and a regroup queued before writes nothing for it', async () => {
  const { db, env, channelId, count } = await scannedChannel();
  try {
    await db.prepare(`INSERT INTO playlist_suggest_decisions (channel_id, group_key, state, playlist_id, actor_id, decided_at)
      VALUES (?, 's:x', 'dismissed', NULL, 'creator', 1)`).bind(channelId).run();
    // A save that is not a delete keeps everything
    await onSuggestChannelChanged(env as never, channelId, { isDeleted: false });
    assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_groups WHERE channel_id = ?', channelId), 1);
    await onSuggestChannelChanged(env as never, channelId, { isDeleted: true });
    for (const table of SUGGEST_TABLES) assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId), 0, table);

    // The regroup an upload queued earlier runs after the delete: the channel is gone, nothing comes back
    await env.channels.delete(channelId);
    const outcome = await runPlaylistSuggestScanStep(env as never, { params: { channelId, phase: 'group' }, actorId: SUGGEST_SYSTEM_ACTOR } as never);
    assert.deepEqual((outcome as { result: unknown }).result, { code: 'not_found', processed: 0 });
    for (const table of SUGGEST_TABLES) assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId), 0, table);
  } finally {
    db.db.close();
  }
});

test('race: the channel is deleted while a regroup builds its groups, so the regroup writes no group', async () => {
  const { db, env, channelId, count } = await scannedChannel();
  try {
    await db.prepare('DELETE FROM playlist_suggest_groups').run();
    await db.prepare('DELETE FROM playlist_suggest_state').run();
    // The step reads the channel once at its start and once more just before its write; the delete lands in between
    const channels = env.channels as unknown as { get(key: string): Promise<unknown> };
    const get = channels.get.bind(channels);
    let reads = 0;
    channels.get = async (key: string) => {
      if (++reads === 2) {
        await env.channels.delete(channelId);
        await onSuggestChannelChanged(env as never, channelId, null);
      }
      return get(key);
    };
    const outcome = await runPlaylistSuggestScanStep(env as never, { params: { channelId, phase: 'group' }, actorId: SUGGEST_SYSTEM_ACTOR } as never);
    assert.equal(reads, 2);
    assert.deepEqual((outcome as { result: unknown }).result, { code: 'not_found', processed: 0 });
    for (const table of SUGGEST_TABLES) assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`, channelId), 0, table);
  } finally {
    db.db.close();
  }
});

test('race: a member deleted after the regroup read its rows is fenced out in the write batch itself', async () => {
  const { db, env, channelId, count } = await scannedChannel();
  try {
    await db.prepare('DELETE FROM playlist_suggest_groups').run();
    // Every check before the batch passes; the delete lands between the reads and the batch
    const kept = await groupChannel(env as never, channelId, Date.now(), async () => {
      await onSuggestVideoRemoved(env as never, 'v1');
      return true;
    });
    assert.equal(kept, 1);
    assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_groups WHERE channel_id = ?', channelId), 0);

    // Every video of the channel gone (its channel cleared) before the batch: no scan state comes back either
    await db.prepare('DELETE FROM playlist_suggest_state').run();
    await groupChannel(env as never, channelId, Date.now(), async () => {
      await db.prepare('DELETE FROM playlist_suggest_videos WHERE channel_id = ?').bind(channelId).run();
      return true;
    });
    assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_state WHERE channel_id = ?', channelId), 0);
    // A channel with nothing indexed still records its scan
    await groupChannel(env as never, channelId);
    assert.equal(await count('SELECT COUNT(*) AS n FROM playlist_suggest_state WHERE channel_id = ?', channelId), 1);
  } finally {
    db.db.close();
  }
});

test('an older channel: videos from before the feature and a regroup after one upload, then the first Studio visit backfills everything', async () => {
  const db = new SqliteD1();
  const channelId = 'ch-old';
  const videos: Record<string, unknown> = {};
  const titles = [
    ...SEASON_PLAYLISTS.slice(0, 2).flatMap((season, s) => [1, 2, 3].map((n) => [`o${s}${n}`, `${season} ｜ الحلقة ${'٠١٢٣٤٥٦٧٨٩'[n]}`])),
    ...['يوسف', 'موسى', 'نوح'].map((name, i) => [`q${i}`, `أبجديات الثقافة ｜ قصص القرآن ｜ ${name}`]),
  ];
  titles.forEach(([id, title], i) => {
    videos[id] = videoFixture({ id, title, channelId, userId: 'creator', createdAt: `2025-0${1 + (i % 9)}-01T00:00:00.000Z` });
  });
  const playlists = { 'pl-old': { id: 'pl-old', channelId, title: SEASON_PLAYLISTS[0], videos: ['o01', 'o02', 'o03'] } };
  const env = {
    ENVIRONMENT: 'test', SEARCH_DB: db, ADMIN_JOBS_QUEUE: new JobsQueue(),
    videos: new MemoryBucket(videos), playlists: new MemoryBucket(playlists),
    channels: new MemoryBucket({ [channelId]: { id: channelId, userId: 'creator', name: 'Older channel' } }),
  };
  try {
    await seedOwnership(db, channelId, titles.map(([id]) => id));
    await db.prepare(`INSERT INTO content_ownership (kind, id, owner_id, channel_id) VALUES ('playlist', 'pl-old', 'creator', ?)`).bind(channelId).run();
    // After the feature shipped, only one video was written (an edit or an upload): its regroup ran
    await onSuggestVideoWritten(env as never, videos.q0);
    await drainJobs(env as never);
    const state = await db.prepare('SELECT full_scan_version FROM playlist_suggest_state WHERE channel_id = ?').bind(channelId).first<{ full_scan_version: number }>();
    assert.equal(state?.full_scan_version, 0, 'a regroup never counts as a full scan');
    const indexed = async () => (await db.prepare('SELECT COUNT(*) AS n FROM playlist_suggest_videos WHERE channel_id = ?').bind(channelId).first<{ n: number }>())?.n;
    assert.equal(await indexed(), 1, 'only the written video is indexed before the backfill');

    // The owner opens Studio › Playlists: the list starts the full scan though a regroup set lastScannedAt
    const app = buildApp((r) => r.route('/api/playlist-suggestions', playlistSuggestionsRouter), { userId: 'creator' });
    const first = await (await app.request(`/api/playlist-suggestions?channelId=${channelId}`, {}, env as never)).json() as { data: { items: unknown[]; activeJob: { status: string } | null } };
    assert.deepEqual([first.data.items.length, first.data.activeJob?.status], [0, 'queued']);
    await drainJobs(env as never);
    assert.equal(await indexed(), titles.length);
    const after = await (await app.request(`/api/playlist-suggestions?channelId=${channelId}`, {}, env as never)).json() as { data: { items: Array<{ title: string; titleEn: string | null; titleAr: string | null }>; activeJob: unknown } };
    // The season with its playlist is not suggested again; the other season and the new one are, by full name, in Arabic
    assert.deepEqual(after.data.items.map((i) => [i.titleAr, i.titleEn]).sort(), [
      ['أبجديات الثقافة ｜ السيرة النبوية', null], ['أبجديات الثقافة ｜ قصص القرآن', null],
    ]);
    assert.equal(after.data.activeJob, null, 'scanned with the current keys: no second scan');
    const done = await db.prepare('SELECT full_scan_version FROM playlist_suggest_state WHERE channel_id = ?').bind(channelId).first<{ full_scan_version: number }>();
    assert.ok((done?.full_scan_version ?? 0) >= 2);
  } finally {
    db.db.close();
  }
});
