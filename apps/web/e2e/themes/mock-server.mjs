// Local API for the theme sweep (playwright.themes.config.ts): canned answers for what the pages
// read, so signed-in pages render their real layout. Never forwards anything.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_API_PORT || 3158);
const base = `http://127.0.0.1:${port}`;
// Only the sweep's own dev server may call it (never a reflected origin)
const siteOrigin = process.env.THEMES_ORIGIN || 'http://localhost:3157';
/** The same build served as production (open-in-app.spec.ts) */
const productionOrigin = process.env.THEMES_PRODUCTION_ORIGIN || 'http://localhost:3159';
const USER = 'theme-sweep-user';
const now = Date.now();
const iso = (h) => new Date(now - h * 3600_000).toISOString();

const thumb = (i) => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${(i * 47) % 360} 60% ${i % 2 ? 80 : 25}%)"/><stop offset="1" stop-color="hsl(${(i * 47 + 90) % 360} 50% ${i % 2 ? 95 : 10}%)"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/></svg>`;

const video = (i) => ({
  id: `v${i}`, title: i % 2 ? `تأملات في التفسير ${i.toLocaleString('ar-EG')}` : `Patience in hardship, part ${i}`, description: 'Sweep video',
  thumbnailUrl: `https://img.example.test/thumb/${i}.svg`, videoUrl: '', userId: 'u2', channel: 'c1', channelId: 'c1',
  channelAvatarUrl: `https://img.example.test/avatar/${i + 7}.svg`, channelName: i % 2 ? 'قناة نور' : 'Noor Channel', channelIsVerified: i % 3 === 0,
  dateCreated: iso(i * 20), dateModified: iso(i * 20), createdAt: iso(i * 20), duration: 125 + i * 600, views: 1000 * i + 7,
  likesCount: 3, dislikesCount: 0, commentsCount: 2, isPublic: true, isLive: i === 3, width: 1920, height: 1080, status: 'ready',
});
// player-fits-screen.spec.ts and vertical-frame.spec.ts (`near`: taller than wide, not 9:16): a ready video of each shape. The spec answers its playlist and segments.
const SHAPES = { tall: [360, 640], near: [480, 600], square: [480, 480], wide: [640, 360] };
const shapeVideo = (id) => {
  const [width, height] = SHAPES[id.slice('shape-'.length)] ?? SHAPES.wide;
  return { ...video(2), id, userId: USER, width, height, duration: 6, isShort: false, uploadStatus: 'ready', studioStatus: 'published', playUrl: `${base}/shapes/${id.slice('shape-'.length)}/master.m3u8`,
    // own-ads.spec.ts: one that may have an ad beside it, and one that may not
    adsAllowed: id === 'shape-wide' };
};
// shorts-tab.spec.ts: channel c7's Shorts. The spec draws their pictures; the third has no views
const SHORTS = Array.from({ length: 10 }, (_, n) => n + 1).map((i) => ({
  ...video(i), id: `short-${i}`, isShort: true, isLive: false, duration: 40, width: 1080, height: 1920, uploadStatus: 'ready', channelId: 'c7', views: i === 3 ? 0 : 1000 * i + 7,
  title: i === 1 ? 'A short reminder about patience when a day goes wrong from its first hour to its last' : video(i).title,
  thumbnailUrl: `https://img.example.test/thumb/short-${i}.svg`,
}));
// home-shorts.spec.ts: the newest Shorts of all channels as GET /api/v1/shorts gives them, 26 of them; every third is channel c9's
const NEWEST_SHORTS = Array.from({ length: 26 }, (_, n) => ({ ...SHORTS[n % 10], id: `short-${n + 1}`, channelId: n % 3 === 2 ? 'c9' : 'c7' })).map((v, n) => ({
  id: v.id, format: 'short', title: v.title, titleLocalized: n === 0 ? { ar: 'تذكرة قصيرة بالصبر حين يتعثر اليوم من أول ساعة فيه إلى آخر ساعة' } : undefined, views: v.views, channelName: v.channelName, channelHandle: null, channelId: v.channelId,
  width: v.width, height: v.height, durationSeconds: 40, poster: `https://img.example.test/thumb/${v.id}.svg`, mp4: null, hls: null, expiresAt: iso(-1), watchUrl: '',
}));
const VIDEOS = Array.from({ length: 12 }, (_, i) => video(i + 1));
// Watch history across days (today, yesterday, this week, older): the Continue watching grid and the
// day-grouped history list
const HISTORY = VIDEOS.slice(0, 10).map((v, i) => {
  const watched = iso([1, 5, 26, 30, 52, 75, 100, 130, 200, 400][i]);
  const percent = i === 3 ? 100 : [38, 72, 12, 0, 55, 90, 25, 64, 47, 81][i];
  return {
    id: `h${i}`, userId: USER, videoId: v.id, videoTitle: v.title, videoThumbnail: v.thumbnailUrl, videoDuration: v.duration,
    channelId: v.channelId, channelName: v.channelName, firstWatchedAt: watched, lastWatchedAt: watched, watchCount: 1,
    progress: Math.round((v.duration * percent) / 100), completed: percent === 100, percentageWatched: percent,
  };
});
const PROFILE = { id: USER, userId: USER, email: 'sweep@example.test', firstName: 'Theme', lastName: 'Sweep', displayName: 'Theme Sweep', dateCreated: iso(1000) };
// The sweep user's own channel: the channel page and the Studio pages (owner role) render it
const CHANNEL = {
  id: 'c1', userId: USER, name: 'Noor Channel', nameLocalized: { ar: 'قناة نور' }, handle: 'noor',
  description: 'Weekly videos on patience, gratitude and the Quran.', avatarUrl: 'https://img.example.test/thumb/7.svg', bannerUrl: 'https://img.example.test/thumb/8.svg',
  isVerified: true, isMain: true, subscriberCount: 1250, subscribersCount: 1250, videoCount: 12, videosCount: 12,
  dateCreated: iso(2000), dateModified: iso(20), createdAt: iso(2000),
};
// A second channel with a long name and handle (channel-design-render.spec.ts: long-text cases)
const LONG_CHANNEL = {
  ...CHANNEL, id: 'c2', handle: 'classical-islamic-studies-centre-west',
  name: 'The Centre for Classical Islamic Studies and Quranic Sciences of the Western Province',
  nameLocalized: { ar: 'مركز الدراسات الإسلامية الكلاسيكية وعلوم القرآن في المنطقة الغربية' },
};
// channel-design-render.spec.ts's own copy of CHANNEL: only c2 and c3 carry the design, so specs running beside it
// (pages.spec.ts on c1) never see it
const DESIGN_CHANNEL = { ...CHANNEL, id: 'c3', handle: 'noor-design' };
// round-things.spec.ts: a channel page that never has a design
const PLAIN_CHANNEL = { ...CHANNEL, id: 'c7', handle: 'noor-plain' };
// channel-steady.spec.ts: someone else's channel, so a member may subscribe to it
const VISITED_CHANNEL = { ...CHANNEL, id: 'c8', userId: 'u2', handle: 'noor-visited' };
// channel-name-words.spec.ts: names that need room, each as someone else's channel and (`-mine`) as the account's own. The id is the handle
const NAMES = { plain: ['Noor Channel', 'قناة نور'], words: ['Understanding Classical Islamic Jurisprudence', 'الاستراتيجيات الفقهية والمصطلحات الإسلامية'], word: ['Internationalization', 'الاستراتيجياتوالمصطلحات'] };
const namedChannel = (id, name, mine) => ({ ...CHANNEL, id, handle: id, userId: mine ? USER : 'u2', name: NAMES[name][0], nameLocalized: { ar: NAMES[name][1] } });
// The channels' published design (channel-design-render.spec.ts sets it; null: none)
let DESIGN = null;
const designSummary = (d) => d && { version: d.version, themeId: d.themeRef ? d.themeRef.split('@')[0] : null, modes: d.modes, accent: d.accent, font: d.font, layout: d.layout ?? null, derivedFor: d.derivedFor, tokens: d.tokens };
const withDesign = (channel) => ({ ...channel, design: designSummary(DESIGN) });
// channel-design-v2-render.spec.ts's own channel and design: its own state, so the v1 spec running in a parallel
// worker (which sets and clears DESIGN) never changes it mid-test. Another owner: the page as a visitor sees it.
const DESIGN_V2_CHANNEL = { ...CHANNEL, id: 'c4', userId: 'u-design-v2', handle: 'noor-designed' };
let DESIGN_V2 = null;
const STUDIO_ROWS = VIDEOS.slice(0, 6).map((v, i) => ({
  ...v, channelId: 'c1', userId: USER, isDraft: i === 4, isPublic: i !== 2,
  studioStatus: ['published', 'published', 'published', 'scheduled', 'drafts', 'processing'][i], failureKind: null,
}));
// Studio's Needs attention list: rows of mixed statuses, each with the reasons the API gives
const ATTENTION_ROWS = [
  { ...STUDIO_ROWS[0], id: 'att1', studioStatus: 'published', attention: ['caption_failed', 'thumbnail_mismatch'] },
  { ...STUDIO_ROWS[1], id: 'att2', studioStatus: 'not_approved', attention: ['not_approved'] },
  { ...STUDIO_ROWS[2], id: 'att3', studioStatus: 'published', attention: ['placeholder_title', 'duplicate'] },
  { ...STUDIO_ROWS[5], id: 'att4', studioStatus: 'processing', attention: ['stuck'] },
];
// Has duplicates: two rows of one open group
const DUPLICATE_ROWS = [
  { ...STUDIO_ROWS[0], id: 'dup1', attention: ['duplicate'], duplicateGroupId: 'g1' },
  { ...STUDIO_ROWS[1], id: 'dup2', attention: ['placeholder_title', 'duplicate'], duplicateGroupId: 'g1' },
];
// open-in-app.spec.ts: a public stream to come, a post and a playlist, each open to everyone
const APP_STREAM = { id: 'app-live', title: 'Questions and answers after the Friday prayer', channelId: 'c1', status: 'scheduled', kind: 'live', scheduledStartTime: '2030-01-04T12:00:00.000Z', dateCreated: iso(5) };
const APP_POST = {
  id: 'app-post', channelId: 'c1', userId: 'u2', type: 'text', content: 'The next lesson is on Friday after Maghrib.', likes: 3, comments: 0, shares: 0, views: 40, createdAt: iso(5),
  pinned: false, status: 'published', visibility: 'public', commentsEnabled: true, channelName: 'Noor Channel', channelNameLocalized: { ar: 'قناة نور' },
};
const APP_LIST = { id: 'app-list', userId: 'u2', channelId: 'c1', channelName: 'Noor Channel', title: 'Patience, from the start', name: 'Patience, from the start', titleLocalized: { ar: 'الصبر من البداية' }, isPublic: true, dateCreated: iso(50), videoCount: 4, videoIds: ['v1', 'v2', 'v4', 'v5'] };
const COMMENTS = [
  { text: 'JazakAllahu khayran, a very clear video.', author: { displayName: 'Viewer One', avatarUrl: `${base}/thumb/9.svg` }, h: 3, edited: false },
  { text: 'بارك الله فيكم، درس نافع', author: { displayName: 'مشاهد', avatarUrl: `${base}/thumb/10.svg` }, h: 30, edited: true },
].map((c, i) => ({
  id: `cm${i}`, userId: `u${i + 3}`, channelId: `ch${i + 3}`, videoId: 'v1', text: c.text, dateCreated: iso(c.h), dateModified: iso(c.h),
  likesCount: 4 - i, dislikesCount: 0, repliesCount: 0, isEdited: c.edited, isDeleted: false, isPinned: false, parentCommentId: null,
  author: { userId: `u${i + 3}`, channelId: `ch${i + 3}`, ...c.author },
}));
const NOTIFS = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, category: 'uploads', notificationType: 'upload_ready', notificationKey: 'uploadReady', params: { videoTitle: `WH${i + 10}_1` }, actionUrl: null, entityId: null, isRead: i > 1, createdAt: iso(i * 24 + 1) }));

// Channel-layer fixtures (e2e/themes/channel-layer.spec.ts): answers per access token, so two
// accounts in one browser each have their own channels and creator tier. Other tokens are unchanged.
// Avatars on an https host the page's CSP allows; the mockup browser answers it (specs leave it unanswered)
const avatar = (i) => `https://img.example.test/avatar/${i}.svg`;
const ch = (id, userId, name, ar, role, isMain = false, i = 1) => ({ id, userId, name, nameLocalized: { ar }, avatarUrl: avatar(i), handle: id, isMain, role });
const tier = (over) => ({ tier: { id: 't1', name: 'Scholar', unlimited: false }, via: 'tier', canUpload: true, canCreateChannel: true, channelsOwned: 0, maxChannels: 3, limits: null, usage: { hour: 0, day: 0 }, ...over });
export const CHANNEL_FIXTURES = {
  // Aisha: owns two channels (her tier allows two: at the limit) and manages one of Omar's
  'nav-aisha': {
    channels: [ch('a1', 'nav-a', 'Tafsir Lessons', 'دروس التفسير', 'owner', true, 2), ch('a2', 'nav-a', 'Hadith Circle', 'حلقة الحديث', 'owner', false, 3), ch('b1', 'nav-b', 'Seerah Weekly', 'السيرة أسبوعيًا', 'admin', false, 4)],
    creator: tier({ canCreateChannel: false, channelsOwned: 2, maxChannels: 2 }),
    profile: { id: 'nav-a', userId: 'nav-a', email: 'aisha@example.com', firstName: 'Aisha', lastName: 'Rahman', displayName: 'Aisha Rahman', displayNameLocalized: { ar: 'عائشة رحمن' } },
  },
  // Omar: owns three channels, may create more
  'nav-omar': {
    channels: [ch('b1', 'nav-b', 'Seerah Weekly', 'السيرة أسبوعيًا', 'owner', true, 4), ch('b2', 'nav-b', 'Arabic Basics', 'أساسيات العربية', 'owner', false, 5), ch('b3', 'nav-b', 'Fiqh Q&A', 'أسئلة الفقه', 'owner', false, 6)],
    creator: tier({ channelsOwned: 3, maxChannels: 5 }),
    profile: { id: 'nav-b', userId: 'nav-b', email: 'omar@example.com', firstName: 'Omar', lastName: 'Khalid', displayName: 'Omar Khalid', displayNameLocalized: { ar: 'عمر خالد' } },
  },
  // Hana: her tier said she could create one more, but another tab used it up: the create is refused
  // (channel_limit) and the tier, read again, is at its limit
  'nav-race': {
    channels: [ch('h1', 'nav-h', 'Quran Recitation', 'تلاوة القرآن', 'owner', true, 7)],
    creator: tier({ channelsOwned: 1, maxChannels: 2 }),
    refuseCreate: tier({ canCreateChannel: false, channelsOwned: 2, maxChannels: 2 }),
  },
  // Owns c1 (CHANNEL): its settings pages open (photo-picker.spec.ts)
  'c1-owner': { channels: [ch('c1', USER, 'Noor Channel', 'قناة نور', 'owner', true, 7)], creator: tier() },
  // The same, with everything that stands above the video editor's preview (editor-steady.spec.ts)
  'c1-credits': { channels: [ch('c1', USER, 'Noor Channel', 'قناة نور', 'owner', true, 7)], creator: tier(), features: { collaborations: true, aiCategorySuggest: true, inlineTranslate: true } },
  // The same with Live on and no picture, so its letter shows (go-live-steps.spec.ts)
  'c1-live': { channels: [{ ...ch('c1', USER, 'Noor Channel', 'قناة نور', 'owner', true), avatarUrl: null }], creator: tier(), features: { live: true } },
  // The same, with premieres (live-titles.spec.ts)
  'c1-premieres': { channels: [{ ...ch('c1', USER, 'Noor Channel', 'قناة نور', 'owner', true), avatarUrl: null }], creator: tier(), features: { live: true, livePremieres: true } },
  // round-things.spec.ts: the same account with a photo and without one, and its channels as the cards of
  // "My channels" show them (a cover or none, a photo or none, cards of different heights, counts of zero)
  'round-photo': {
    channels: [ch('c1', USER, 'Noor Channel', 'قناة نور', 'owner', true, 7)], creator: tier(),
    profile: { displayNameLocalized: { ar: 'سارة نور' }, displayName: 'Sara Noor', avatarUrl: 'https://img.example.test/thumb/5.svg', coverUrl: 'https://img.example.test/thumb/8.svg' },
    owned: [
      { id: 'c1', userId: USER, name: 'Noor Channel', nameLocalized: { ar: 'قناة نور' }, handle: 'noor', isMain: true, isVerified: true, description: 'Weekly videos on patience, gratitude and the Quran, with a question from the viewers at the end of each one.', descriptionLocalized: { ar: 'مرئيات أسبوعية عن الصبر والشكر والقرآن، وفي آخر كل منها سؤال من المشاهدين.' }, avatarUrl: 'https://img.example.test/thumb/7.svg', coverUrl: 'https://img.example.test/thumb/8.svg', subscribersCount: 1230, videosCount: 56 },
      { id: 'c5', userId: USER, name: 'Tafsir Lessons', nameLocalized: { ar: 'دروس التفسير' }, handle: 'tafsir', avatarUrl: 'https://img.example.test/thumb/3.svg', subscribersCount: 0, videosCount: 0 },
      { id: 'c6', userId: USER, name: 'Hadith Circle', nameLocalized: { ar: 'حلقة الحديث' }, handle: 'hadith', description: 'One hadith a day.', descriptionLocalized: { ar: 'حديث كل يوم.' }, coverUrl: 'https://img.example.test/thumb/2.svg', subscribersCount: 5, videosCount: 0 },
    ],
  },
  'round-letter': {
    channels: [ch('c1', USER, 'Noor Channel', 'قناة نور', 'owner', true, 7)], creator: tier(),
    profile: { displayNameLocalized: { ar: 'سارة نور' }, displayName: 'Sara Noor' },
    owned: [{ id: 'c6', userId: USER, name: 'Hadith Circle', nameLocalized: { ar: 'حلقة الحديث' }, handle: 'hadith', subscribersCount: 0, videosCount: 3 }],
  },
  // Helps run the channels of channel-name-words.spec.ts and channel-steady.spec.ts, and owns none
  'name-manager': { channels: [ch('c8', 'u2', 'Noor Channel', 'قناة نور', 'admin'), ...['plain', 'words', 'word'].map((n) => ch(`name-${n}`, 'u2', n, n, 'admin'))], creator: tier() },
  // A viewer: no channel, no creator tier (no uploads, no channels)
  'nav-viewer': {
    channels: [],
    creator: { tier: null, via: 'none', canUpload: false, canCreateChannel: false, channelsOwned: 0, maxChannels: null, limits: null, usage: { hour: 0, day: 0 } },
  },
};

/** Features GET /api/me/features turns on (studio-filters-shots: shortsSuggest); none by default and after a reset */
let FEATURES = {};

const FIXTURE_START = JSON.stringify(CHANNEL_FIXTURES);
/** Back to the start (each test that changes a fixture resets it first). */
function resetFixtures() {
  const start = JSON.parse(FIXTURE_START);
  for (const key of Object.keys(CHANNEL_FIXTURES)) CHANNEL_FIXTURES[key] = start[key];
  FEATURES = {};
  // Do NOT clear DESIGN here: DESIGN only serves c2/c3 (owned exclusively by
  // channel-design-render.spec.ts, which resets it via POST /__fixtures/design).
  // Parallel workers in composer-shots / channel-layer call /__fixtures/reset in
  // beforeEach and were wiping DESIGN mid-test.
}

function fixtureAnswer(path, token, method) {
  const f = CHANNEL_FIXTURES[token];
  if (!f) return undefined;
  if (path === '/api/channels/access') return { status: 200, body: { success: true, data: f.channels } };
  if ((path === '/api/profile' || path === '/api/profiles/me') && f.profile) return { status: 200, body: { ...PROFILE, ...f.profile } };
  if (path === '/api/channels' && method === 'GET' && f.owned) return { status: 200, body: { data: f.owned, cursor: '', limit: 100 } };
  if (path === '/api/me/creator') return { status: 200, body: { success: true, result: f.creator } };
  if (path === '/api/me/features' && f.features) return { status: 200, body: { success: true, features: f.features } };
  // Creating a channel past the tier's limit is refused the way api-videos refuses it
  if (path === '/api/channels' && method === 'POST' && (f.refuseCreate || !f.creator.canCreateChannel)) {
    if (f.refuseCreate) f.creator = f.refuseCreate;
    return { status: 403, body: { success: false, error: 'channel_limit', code: 'channel_limit', maxChannels: f.creator.maxChannels } };
  }
  return undefined;
}

// Public profiles (round-things.spec.ts): @sara has a photo, @plain has none
const PUBLIC_CHANNELS = [CHANNEL, { id: 'c6', name: 'Hadith Circle', nameLocalized: { ar: 'حلقة الحديث' }, handle: 'hadith' }];
const publicProfile = (handle) => ({
  id: `u-${handle}`, handle, displayName: 'Sara Noor', resolvedDisplayName: 'Sara Noor', displayNameLocalized: { ar: 'سارة نور' }, dateCreated: iso(9000),
  bio: 'I collect lessons on patience.', bioLocalized: { ar: 'أجمع دروسًا عن الصبر.' }, channels: PUBLIC_CHANNELS, sections: { subscriptions: true, playlists: false },
  ...(handle === 'sara' && { avatarUrl: 'https://img.example.test/thumb/5.svg', coverUrl: 'https://img.example.test/thumb/8.svg' }),
});

function answer(path, params = new URLSearchParams()) {
  const reader = path.match(/^\/api\/users\/by-handle\/(sara|plain)(\/subscriptions)?$/);
  if (reader) return { success: true, result: reader[2] ? { items: PUBLIC_CHANNELS, page: 1, hasMore: false } : { profile: publicProfile(reader[1]) } };
  if (path.startsWith('/thumb/')) return null;
  if (path === '/api/profile' || path === '/api/profiles/me') return PROFILE;
  if (path === '/api/me/features') return { success: true, features: FEATURES };
  // Studio Content > Shorts suggestions (studio-filters-shots): none yet, its empty board
  if (path === '/api/studio/short-suggestions' || /^\/api\/channels\/[^/]+\/short-suggestions$/.test(path)) return { success: true, data: { items: [], nextCursor: null } };
  // The default account owns channel c1 (Studio and upload pages) and holds a creator tier: /upload is
  // an uploader's page, and without a tier it is the not-found page (wiki "Product rules → Hidden when off")
  if (path === '/api/me/creator') return { success: true, result: tier() };
  if (path === '/api/notifications/unread-count') return { success: true, result: { unreadCount: 2, unseenCount: 2, menuOpen: 'seen' } };
  if (path === '/api/notifications') return { success: true, result: { items: NOTIFS, nextCursor: null, unreadCount: 2, unseenCount: 2, menuOpen: 'seen' } };
  if (path === '/api/search' && params.get('q') === 'tall') return { success: true, results: VIDEOS.slice(0, 6).map((v) => ({ type: 'video', id: v.id, score: 1, video: v, channel: { id: 'c1', name: v.channelName } })), cursor: null, total: 6, type: 'all' };
  if (path === '/api/search/suggestions') return { data: [
    { text: 'quran recitation', type: 'query' },
    { text: 'Noor Channel', type: 'channel', id: 'c1', subtitle: '@noor', verified: true, thumbnailUrl: `${base}/thumb/3.svg` },
    ...VIDEOS.slice(0, 4).map((v) => ({ text: v.title, type: 'video', id: v.id, subtitle: v.channelName, thumbnailUrl: v.thumbnailUrl })),
    { text: 'Tafsir', type: 'category', count: 12 },
  ] };
  if (path === '/api/channels/c4/design') return { success: true, result: { design: DESIGN_V2, themeCss: null, summary: designSummary(DESIGN_V2) } };
  if (/^\/api\/channels\/c4\/sections(\/populated)?$/.test(path)) return { success: true, result: { sections: [], pagination: { cursor: '', hasMore: false, total: 0 } } };
  if (path === '/api/channels/c4' || path === `/api/channels/by-handle/${DESIGN_V2_CHANNEL.handle}`) return { ...DESIGN_V2_CHANNEL, design: designSummary(DESIGN_V2) };
  if (path === '/api/channels/c2/design' || path === '/api/channels/c3/design') return { success: true, result: { design: DESIGN, themeCss: null, summary: designSummary(DESIGN) } };
  // The channel page's Home sections: none yet (its empty state, not an error)
  if (/^\/api\/channels\/c[2378]\/sections(\/populated)?$/.test(path)) return { success: true, result: { sections: [], pagination: { cursor: '', hasMore: false, total: 0 } } };
  if (path === '/api/channels/c2' || path === `/api/channels/by-handle/${LONG_CHANNEL.handle}`) return withDesign(LONG_CHANNEL);
  if (path === '/api/channels/c7' || path === `/api/channels/by-handle/${PLAIN_CHANNEL.handle}`) return PLAIN_CHANNEL;
  const named = path.match(/^\/api\/channels\/(?:by-handle\/)?(name-(plain|words|word)(-mine)?)(\/design|\/sections|\/sections\/populated)?$/);
  if (named) return named[4] === '/design' ? { success: true, result: { design: null, themeCss: null, summary: null } } : named[4] ? { success: true, result: { sections: [], pagination: { cursor: '', hasMore: false, total: 0 } } } : namedChannel(named[1], named[2], named[3]);
  if (path === '/api/channels/c8' || path === `/api/channels/by-handle/${VISITED_CHANNEL.handle}`) return VISITED_CHANNEL;
  if (path === '/api/channels/c8/design') return { success: true, result: { design: null, themeCss: null, summary: null } };
  if (path === '/api/channels/c7/design') return { success: true, result: { design: null, themeCss: null, summary: null } };
  if (path === '/api/channels/c3' || path === `/api/channels/by-handle/${DESIGN_CHANNEL.handle}`) return withDesign(DESIGN_CHANNEL);
  if (/^\/api\/channels\/c1(\/owner)?$/.test(path)) return CHANNEL;
  // Studio Content > Videos: one row per status, and the tab counts
  if (path === '/api/channels/c1/content') {
    if (params.get('status') === 'needs_attention') return { success: true, result: { items: ATTENTION_ROWS, cursor: null } };
    if (params.get('duplicates') === 'true') return { success: true, result: { items: DUPLICATE_ROWS, cursor: null } };
    return { success: true, result: { items: STUDIO_ROWS, cursor: null } };
  }
  if (path === '/api/channels/c1/content/summary') return { success: true, result: { counts: { all: 13, published: 9, scheduled: 1, drafts: 1, processing: 1, in_review: 0, not_approved: 1, failed: 0, needs_attention: ATTENTION_ROWS.length, duplicates: DUPLICATE_ROWS.length } } };
  if (/^\/api\/videos\/[^/]+\/comments$/.test(path)) return { success: true, result: { comments: COMMENTS, nextCursor: null, total: COMMENTS.length, sort: 'newest', commentSettings: 'on' } };
  if (/^\/api\/videos\/[^/]+\/collaborators$/.test(path)) return { success: true, data: { revision: 'r1', limit: 10, collaborators: [
    { id: 'col1', channel: { id: 'c5', name: 'Tafsir Lessons', nameLocalized: { ar: 'دروس التفسير' }, handle: 'tafsir' }, state: 'accepted', analytics: true },
    { id: 'col2', channel: { id: 'c6', name: 'Hadith Circle', nameLocalized: { ar: 'حلقة الحديث' }, handle: 'hadith' }, state: 'waiting', analytics: false },
  ] } };
  if (/^\/api\/videos\/[^/]+\/kids-check$/.test(path)) return { success: true, result: { state: 'checking', kidsCategory: true, reasons: [], canAskAgain: false, asked: false } };
  if (path === '/api/videos/category-suggestions') return { success: true, result: { status: 'empty', preselect: null, lowConfidence: false, category: null, confidence: null, options: [], model: null, outcome: 'none', categorySource: null } };
  if (/^\/api\/videos\/[^/]+\/audio-tracks$/.test(path)) return { success: true, data: { tracks: [], package: { status: 'none', playing: false }, limit: { allowed: 0, used: 0, unlimited: false }, detected: null, detecting: false, ready: true } };
  if (/^\/api\/videos\/shape-[a-z]+$/.test(path)) return shapeVideo(path.split('/').pop());
  // short-player.spec.ts: the newest Shorts, playable
  if (/^\/api\/videos\/short-\d+$/.test(path)) {
    const short = NEWEST_SHORTS.find((s) => s.id === path.split('/').pop());
    if (short) return { ...shapeVideo('shape-tall'), id: short.id, playUrl: `${base}/shapes/${short.id}/master.m3u8`, isShort: true, title: short.title, titleLocalized: short.titleLocalized, channelId: short.channelId, channel: short.channelId, userId: 'u2' };
  }
  if (path === '/api/videos/private-short') return { ...shapeVideo('shape-tall'), id: 'private-short', isShort: true, isPublic: false };
  if (path === '/api/videos/processing-short') return { ...shapeVideo('shape-tall'), id: 'processing-short', isShort: true, uploadStatus: 'processing', playUrl: undefined, userId: 'u2' };
  if (/^\/api\/videos\/[^/]+$/.test(path)) return { ...VIDEOS[0], id: path.split('/').pop() };
  if (path === '/api/live-streams/app-live') return { success: true, result: { stream: APP_STREAM } };
  if (path === '/api/live-streams/app-live/state') return { success: true, result: { streamId: APP_STREAM.id, sessionId: null, status: 'scheduled', sessionStatus: null, kind: 'live', receiving: false, playbackUrl: null, vodUrl: null, startedAt: null, endedAt: null, bitrateKbps: null, scheduledStartTime: APP_STREAM.scheduledStartTime, provider: null, qoe: { sampleRate: 0 } } };
  if (path === '/api/community/posts/app-post' || path === '/api/community/channels/c1/posts/app-post') return APP_POST;
  if (/^\/api\/community\/.*posts\/app-post\/comments$/.test(path)) return { success: true, comments: [], nextCursor: null, total: 0 };
  if (path === '/api/playlists/app-list') return { ...APP_LIST, videoItems: VIDEOS.filter((v) => APP_LIST.videoIds.includes(v.id)) };
  if (path === '/api/watch-history/settings') return { paused: false };
  if (path === '/api/watch-history') return { entries: HISTORY, total: HISTORY.length, hasMore: false };
  if (path === '/api/explore') return { success: true, seasonal: [], categories: [], newChannels: [CHANNEL] };
  if (/^\/api\/library\/(watch-later|liked)$/.test(path)) return { success: true, result: { items: VIDEOS.slice(0, 8), nextCursor: null, total: 8, videoIds: VIDEOS.slice(0, 8).map((v) => v.id) } };
  if (/videos|search|history|feed|library|watch-later|liked|trending|explore|recommend/.test(path)) return { cursor: '', limit: 12, data: VIDEOS, items: VIDEOS, videos: VIDEOS, success: true, result: { items: VIDEOS, videos: VIDEOS, nextCursor: null } };
  if (/channels/.test(path)) return { success: true, data: [], result: [], items: [], channels: [] };
  return { success: true, data: [], result: [], items: [] };
}

/** Who is live and to come, per access token (live-page-steady.spec.ts): POST /__fixtures/live?token= with `{ live, scheduled }` */
const LIVE = new Map();

/** Longer than the server waits for a part of Home (lib/ssr/first-data.ts) */
const HOME_TOKENS = new Set(['home-shorts', 'few-shorts', 'no-shorts', 'no-videos']);
const late = () => new Promise((done) => { setTimeout(done, 1800); });

createServer(async (req, res) => {
  const { pathname: path, searchParams } = new URL(req.url, base);
  const cors = { 'access-control-allow-origin': req.headers.origin === productionOrigin ? productionOrigin : siteOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, content-type, x-channel-id, channelid, range', 'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS', vary: 'Origin' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (path.startsWith('/thumb/')) { res.writeHead(200, { ...cors, 'content-type': 'image/svg+xml' }); return res.end(thumb(parseInt(path.slice(7), 10) || 1)); }
  // The stream of a shape (fixtures/shapes), in parts as Safari's own player asks for it: a spec cannot answer that one
  const media = /^\/shapes\/([\w-]+)\/(\w+\.(?:m3u8|mp4|m4s))$/.exec(path);
  if (media) {
    const file = readFileSync(new URL(`fixtures/shapes/${media[1].startsWith('short-') ? 'tall' : media[1]}/${media[2]}`, import.meta.url));
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '') ?? [];
    const end = Math.min(to ? Number(to) : file.length - 1, file.length - 1);
    const part = from === undefined ? file : file.subarray(Number(from), end + 1);
    res.writeHead(from === undefined ? 200 : 206, { ...cors, 'content-type': path.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4', 'accept-ranges': 'bytes', 'content-length': part.length, ...(from !== undefined && { 'content-range': `bytes ${from}-${end}/${file.length}` }) });
    return res.end(part);
  }
  if (path === '/__fixtures/reset') { resetFixtures(); res.writeHead(204, cors); return res.end(); }
  if (path === '/__fixtures/features' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { FEATURES = body ? JSON.parse(body) : {}; res.writeHead(204, cors); res.end(); });
    return;
  }
  if (path === '/__fixtures/design-v2' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { DESIGN_V2 = body ? JSON.parse(body) : null; res.writeHead(204, cors); res.end(); });
    return;
  }
  if (path === '/__fixtures/design' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { DESIGN = body ? JSON.parse(body) : null; res.writeHead(204, cors); res.end(); });
    return;
  }
  if (path === '/__fixtures/live' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { LIVE.set(searchParams.get('token'), JSON.parse(body)); res.writeHead(204, cors); res.end(); });
    return;
  }
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  // The home hero's video, with a title long enough to wrap: English, or Arabic for home-hero.spec.ts's own token
  if (path === '/api/discovery/featured') {
    if (token === 'late-home') await late();
    const title = token === 'hero-ar' ? 'شرح الأربعين النووية مع أسئلة الحاضرين وأجوبتها' : 'An explanation of the Forty Hadith with questions and answers';
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: { ...VIDEOS[1], title }, metadata: { source: 'pin' } }));
  }
  // channel-steady.spec.ts: whether the member subscribes, in time for the server or later than it waits
  const statusOf = path.match(/^\/api\/channels\/(c8|name-[a-z-]+)\/subscriptions\/status$/)?.[1];
  if (statusOf) {
    if (token.startsWith('late-')) await late();
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, result: { channelId: statusOf, isSubscribed: token.endsWith('subscriber'), subscriberCount: VISITED_CHANNEL.subscriberCount } }));
  }
  if (path === '/api/live-streams' && LIVE.has(token)) {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, result: { data: LIVE.get(token)[searchParams.get('status')] ?? [], cursor: '' } }));
  }
  // home-shorts.spec.ts: three Shorts only, none to be had, or later than the server waits
  if (path === '/api/v1/shorts') {
    if (token === 'late-home') await late();
    // shorts-bar.spec.ts: an API that takes six seconds
    if (token === 'slow-shorts') await new Promise((done) => { setTimeout(done, 6000); });
    if (token === 'no-shorts') {
      res.writeHead(503, { ...cors, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'shorts_unavailable' }));
    }
    const from = NEWEST_SHORTS.findIndex((v) => v.id === searchParams.get('after')) + 1;
    const to = token === 'few-shorts' ? 3 : from + Number(searchParams.get('limit') ?? 5);
    // Later pages fail; and a guest's blocked channel is left out (wiki AUN-VIEWER-BLOCKS: `c` and its id, joined by dots)
    if (token === 'later-shorts-fail' && from > 0) {
      res.writeHead(503, { ...cors, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'shorts_unavailable' }));
    }
    const blocked = String(req.headers['x-viewer-blocks'] ?? '').split('.');
    const items = NEWEST_SHORTS.slice(from, to).filter((v) => !blocked.includes(`c${v.channelId}`));
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ items, next: to < NEWEST_SHORTS.length && token !== 'few-shorts' ? items.at(-1)?.id ?? null : null }));
  }
  // The list on Home has a Short in it unless it is asked for videos only
  if (path === '/api/videos' && HOME_TOKENS.has(token)) {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: token === 'no-videos' ? [] : searchParams.get('format') === 'video' ? VIDEOS : [SHORTS[0], ...VIDEOS], cursor: '' }));
  }
  if (path === '/api/discovery/home' && HOME_TOKENS.has(token)) {
    const rail = (key) => ({ key, rail: key, info: { mode: key, label: key, signalItems: 1, computedAt: '' }, data: VIDEOS.slice(0, 8) });
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: { rails: token === 'no-videos' ? [] : ['popular', 'featured'].map(rail) } }));
  }
  // Home when the API is slow (home-late.spec.ts): later than the server waits, so the page asks itself
  if (path === '/api/discovery/home' && token === 'late-home') {
    await late();
    const rail = (key) => ({ key, rail: key, info: { mode: key, label: key, signalItems: 1, computedAt: '' }, data: VIDEOS.slice(0, 8) });
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: { rails: ['trending', 'new', 'popular'].map(rail) } }));
  }
  // short-player.spec.ts: a Short that is gone, one only its owner may see, and channel c9's own list (every third of the public one)
  if ((path === '/api/videos/short-7' && token === 'gone-short') || (path === '/api/videos/private-short' && !token)) {
    res.writeHead(404, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'not found' }));
  }
  if (path === '/api/channels/c9/shorts') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: NEWEST_SHORTS.filter((v) => v.channelId === 'c9'), cursor: '', limit: 24 }));
  }
  // shorts-tab.spec.ts; with `late-shorts`, later than the server waits
  if (path === '/api/channels/c7/shorts') {
    if (token === 'late-shorts') await late();
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: SHORTS, cursor: '', limit: 24 }));
  }
  if (path === '/api/channels/c7/tabs' && LIVE.has(token)) {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ defaultTab: 'home', tabs: ['home', 'live', 'about'].map((id, position) => ({ id, visible: true, position })) }));
  }
  // The same streams as a channel's Live tab reads them
  if (path === '/api/channels/c7/live' && LIVE.has(token)) {
    const all = ['live', 'scheduled', 'ended'].flatMap((status) => (searchParams.get('active') && status !== 'live' ? [] : LIVE.get(token)[status] ?? []));
    const item = ({ id, title, titleLocalized, status, kind, actualStartTime, scheduledStartTime }) => ({ ...VIDEOS[0], id, title, titleLocalized, channelId: 'c7', liveStream: { status, kind, actualStartTime, scheduledStartTime, currentViewers: 0 } });
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: all.map(item), cursor: '' }));
  }
  const fixture = fixtureAnswer(path, token, req.method);
  if (fixture) {
    res.writeHead(fixture.status, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify(fixture.body));
  }
  res.writeHead(200, { ...cors, 'content-type': 'application/json' });
  res.end(JSON.stringify(answer(path, searchParams)));
}).listen(port, '127.0.0.1', () => console.log(`mock api on ${base}`));
