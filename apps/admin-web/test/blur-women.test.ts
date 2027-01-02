/**
 * Women blurred in the admin (docs/features/blur-women.md §The team's page): the list says what people say, the clear
 * picture comes only when asked for, a decision sends only what was changed, and a box can be drawn without a mouse.
 */
import { routerCalls, stubModule, testRouter } from './support/next-navigation-stub';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import * as React from 'react';
import { createTranslator, formatMonthName, type Translator } from '../src/i18n/translate';
import type { BlurCaseView, BlurOverview, BlurPerson, Box } from '../src/lib/api/blur-women-types';
import { AdminApiError } from '../src/lib/api/errors';
import { keptChoices, marksChanged, marksOf, rebaseMarks } from '../src/lib/blur-draft';
import { fits, keyOnBox, moveBox, parseClock, pictureIn, sizeBox } from '../src/lib/blur-box';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';
import { dropBubbles, renderStatic } from './support/render';
import { saveEndsPageProblems } from './support/save-ends-page';
import { resolveServer } from './support/server-page';

(globalThis as unknown as { React: unknown }).React = React;
const calls: unknown[][] = [];
let answer: unknown = { ok: true, data: {} };
let overview: BlurOverview | null;
let list: unknown;
let one: BlurCaseView | Error;
let locale: 'en' | 'ar' = 'en';
const stub = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); return answer; };
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/blur-women'), {
  lookAtBlurCase: stub('look'), decideBlurCase: stub('decide'), undoBlurCase: stub('undo'), openBlurCase: stub('open'), tryBlurCheckAgain: stub('again'),
  getBlurOverview: async () => overview, getBlurCase: async (id: string) => { calls.push(['case', id]); if (one instanceof Error) throw one; return one; }, listBlurCases: async (q: unknown) => { calls.push(['cases', q]); return list; }, listBlurFiles: async (q: unknown) => { calls.push(['files', q]); return list; },
});
stubModule(require.resolve('../src/lib/area-access'), { requireTab: async () => ({}) });
stubModule(require.resolve('../src/lib/list/page-size-server'), { tablePageSize: async () => 10 });
stubModule(require.resolve('../src/i18n/server'), { getI18n: async () => ({ locale, t: createTranslator(locale) }), getLocale: async () => locale });
const { BlurCase } = require('../src/app/(protected)/moderation/review/women/[id]/BlurCase') as typeof import('../src/app/(protected)/moderation/review/women/[id]/BlurCase');
const { default: Page } = require('../src/app/(protected)/moderation/review/women/page') as typeof import('../src/app/(protected)/moderation/review/women/page');
const { default: CasePage } = require('../src/app/(protected)/moderation/review/women/[id]/page') as typeof import('../src/app/(protected)/moderation/review/women/[id]/page');
const { saidLines } = require('../src/components/blur-women/text') as typeof import('../src/components/blur-women/text');

const KEEP = { action: 'keep', actorId: 'mod-2', at: 9 };
const plain = (html: string) => dropBubbles(html).split(/<[^>]*>/).join(' ').replace(/\s+/g, ' ');
const NAME = { title: null, titleLocalized: null, pictureKind: null, channelName: null, ownerName: null, image: 'https://m.test/shown.jpg' };
const PICTURE: BlurCaseView = { ...NAME, id: 'c1', file: 'f1', encode: 'e1', kind: 'picture', subject: '/a.jpg', pictureKind: 'profile_avatar', ownerName: 'Yusuf Karim', status: 'open', decision: null, decidedAt: null, applied: 'none', tellsOwner: false, version: 3, shown: 'women', requests: [{ want: 'show', owner: true, at: 1, atMs: null }], log: [] };
const VIDEO: BlurCaseView = {
  ...PICTURE, id: 'c2', preview: { playUrl: null, videoUrl: 'https://m.test/v.mp4' }, kind: 'video', subject: 'v1', title: 'The morning lesson', titleLocalized: { ar: 'درس الصباح' }, pictureKind: null, ownerName: null, channelName: 'Masjid An-Nur', shown: 'blurred', requests: [{ want: 'blur', owner: false, at: 1, atMs: 185_000 }],
  video: { check: 'done', failed: false, marginMs: 10_000, marks: [], people: [{ n: 1, fromMs: 0, toMs: 760_000, atMs: 30_000, box: [0.1, 0.1, 0.3, 0.9], blurred: true }, { n: 2, fromMs: 185_000, toMs: 250_000, atMs: 200_000, box: [0.5, 0.1, 0.7, 0.9], blurred: false }] },
};
const element = (detail: BlurCaseView) => React.createElement(BlurCase, { detail });
const withVideo = (video: Partial<NonNullable<BlurCaseView['video']>>, more: Partial<BlurCaseView> = {}): BlurCaseView => ({ ...VIDEO, ...more, video: { ...VIDEO.video!, ...video } });

beforeEach(() => {
  calls.length = 0;
  routerCalls.length = 0;
  answer = { ok: true, data: {} };
  locale = 'en';
  list = { items: [], cursor: null, total: 0 };
  overview = { counts: { open: 3, failed: 1, waiting: 12, blurred: 25, decided: 0 }, checked: 340, hoursThisMonth: 5.2, budget: { month: '2027-01', limit: 23, spent: 16.1, reachedAt: null } };
});

describe('the words', () => {
  const t = { en: createTranslator('en'), ar: createTranslator('ar') };
  const said = (row: object, lang: 'en' | 'ar' = 'en') => saidLines({ kind: 'video', byOwner: false, show: 0, blur: 0, blurAtMs: null, ...row } as never, t[lang] as Translator, lang);
  it('say who said what, and how many', () => {
    assert.deepEqual(said({ show: 4 }), ['4 viewers: a man is blurred']);
    assert.deepEqual(said({ show: 4 }, 'ar'), ['٤ مشاهدين: رجل مموّه']);
    assert.deepEqual(said({ blur: 1, blurAtMs: 185_000 }), ['A viewer: a woman is not blurred, at 3:05']);
    assert.deepEqual(said({ blur: 1, blurAtMs: 185_000 }, 'ar'), ['مشاهد: امرأة غير مموّهة عند ٣:٠٥']);
    assert.deepEqual(said({ show: 3, byOwner: true, blur: 1 }), ['The owner: a man is blurred', '2 viewers: a man is blurred', 'A viewer: a woman is not blurred']);
    assert.deepEqual(said({ kind: 'picture', show: 1, byOwner: true }, 'ar'), ['صاحبها: ليس فيها امرأة']);
  });
  it('name the month, and the day the checks go on', () => {
    assert.deepEqual([formatMonthName('2027-01', 'en'), formatMonthName('2027-01', 'ar'), formatMonthName('2027-01', 'ar', true), formatMonthName('2026-12', 'en', true)], ['January', 'يناير', '١ فبراير', 'January 1']);
  });
});

describe('the list', () => {
  const page = async (search: Record<string, string> = {}) => renderStatic((await resolveServer(await Page({ searchParams: Promise.resolve(search) }))) as React.ReactElement, locale);
  it('shows the month and what people say, in both languages', async () => {
    list = { items: [{ ...NAME, id: 'c2', kind: 'video', subject: 'v1', title: 'The morning lesson', titleLocalized: { ar: 'درس الصباح' }, channelName: 'Masjid An-Nur', waitingSince: 1, decidedAt: null, decision: null, applied: 'none', show: 4, blur: 0, blurAtMs: null, byOwner: false }], cursor: null };
    const english = plain(await page());
    for (const text of ['$16.10 of $23 used in January', 'Checked this month: 5.2 hours', '4 viewers: a man is blurred', 'The morning lesson', 'Masjid An-Nur']) assert.ok(english.includes(text), text);
    assert.ok(!english.includes('has stopped'));
    locale = 'ar';
    overview!.budget!.reachedAt = '2027-01-20T00:00:00.000Z';
    const arabic = plain(await page());
    for (const text of ['استُخدم ١٦٫١٠ من ٢٣ دولارًا في يناير', 'فُحص هذا الشهر: ٥٫٢ ساعة', '٤ مشاهدين: رجل مموّه', 'درس الصباح', 'ويعود الفحص في ١ فبراير.']) assert.ok(arabic.includes(text), text);
    assert.deepEqual(calls[0], ['cases', { status: 'open', cursor: undefined, limit: 10 }]);
  });
  it('of what could not be checked says why, and offers another try', async () => {
    list = { items: [{ ...NAME, kind: 'video', subject: 'v1', title: 'Open day', at: 1, reason: 'long', seconds: 9 }], total: 31, cursor: '0~5~aa-1' };
    const html = await page({ view: 'failed', cursor: '0~9~v-7' });
    assert.deepEqual(calls[0], ['files', { list: 'failed', cursor: '0~9~v-7', limit: 10 }]);
    assert.match(plain(html), /Too long for the monthly limit/);
    assert.match(html, /aria-label="Try again: Open day"/);
    assert.doesNotMatch(await page({ view: 'blurred' }), /women-again/);
  });
  it('of what waits says so, also when nothing else is known about it', async () => {
    const row = { ...NAME, kind: 'video', title: 'Open day', at: 1, seconds: 9 };
    list = { items: [{ ...row, subject: 'a', reason: null }, { ...row, subject: 'b', reason: 'making' }], total: 2 };
    const rows = async (view: string) => (await page({ view })).split('data-testid="women-row"').slice(1).map(plain);
    const [waits, making] = await rows('waiting');
    assert.match(waits!, /In line/);
    assert.match(making!, /The blurred version is being made/);
    assert.doesNotMatch(making!, /In line/);
    assert.doesNotMatch((await rows('failed'))[0]!, /In line/);
    locale = 'ar';
    assert.match((await rows('waiting'))[0]!, /في الدور/);
  });
  it('says when something can\'t be shown, in both languages, and then not that there is nothing', async () => {
    for (const view of ['open', 'failed']) for (const [lang, words] of [['en', /Some items can’t be shown\./], ['ar', /بعض العناصر لا يمكن عرضها\./]] as const) {
      locale = lang;
      list = { items: [], cursor: null, total: 1, withheld: true };
      const html = await page({ view });
      assert.match(plain(html), words);
      assert.doesNotMatch(html, /women-empty/);
      list = { items: [], cursor: null, total: 0, withheld: false };
      assert.doesNotMatch(await page({ view }), /women-withheld/);
    }
  });
  it('goes on from the last file, and takes no address of another list', async () => {
    list = { items: [], cursor: '0~5~aa-1', total: 31 };
    assert.match(await page({ view: 'blurred' }), /cursor=0(~|%7E)5(~|%7E)aa-1/);
    for (const cursor of ['12~c-1', "0~1~'", '0~1']) await page({ view: 'blurred', cursor });
    assert.ok(calls.every((c) => (c[1] as { cursor?: string }).cursor === undefined));
  });
  it('an address that means nothing shows the first page of what waits for the team', async () => {
    await page({ view: 'other', cursor: "1' OR 1" });
    await page({ cursor: '12~c-1' });
    assert.deepEqual(calls, [['cases', { status: 'open', cursor: undefined, limit: 10 }], ['cases', { status: 'open', cursor: '12~c-1', limit: 10 }]]);
  });
  it('says when it could not be loaded, and not that it is switched off', async () => {
    list = Promise.reject(new Error('away'));
    const html = await page();
    assert.match(html, /women-error/);
    assert.doesNotMatch(html, /women-off|women-empty/);
  });
  it('of what was decided says what, and what became of it', async () => {
    const row = { ...NAME, kind: 'video', title: 'Open day', waitingSince: null, decidedAt: 1, show: 0, blur: 0, blurAtMs: null, byOwner: false };
    list = { items: [{ ...row, id: 'a', subject: 'a', decision: 'show', applied: 'waits' }, { ...row, id: 'b', subject: 'b', decision: 'people', applied: 'failed' }, { ...row, id: 'c', subject: 'c', decision: 'keep', applied: 'done' }], cursor: null };
    const rows = (await page({ view: 'decided' })).split('data-testid="women-row"').slice(1).map(plain);
    assert.match(rows[0]!, /Shown to everyone The new version is being made/);
    assert.match(rows[1]!, /Changed person by person The new version could not be made/);
    assert.match(rows[2]!, /Left as it was/);
    assert.doesNotMatch(rows.join(' '), /Women were found|new version.*new version.*new version/);
    assert.deepEqual(calls[0], ['cases', { status: 'decided', cursor: undefined, limit: 10 }]);
  });
  it('says that it is switched off, and asks for nothing', async () => {
    overview = null;
    assert.match(plain(await page()), /switched off, so there is nothing to decide here/);
    assert.deepEqual(calls, []);
  });
});

describe('a box', () => {
  const box: Box = [0.4, 0.4, 0.6, 0.8];
  it('stays in the picture and never gets too small to hold', () => {
    assert.deepEqual(moveBox(box, 0.9, -0.9), [0.8, 0, 1, 0.4]);
    assert.deepEqual(sizeBox(box, -1, 1), [0.4, 0.4, 0.44, 1]);
    assert.deepEqual(sizeBox([0.99, 0.99, 1, 1], -1, -1), [0.99, 0.99, 1, 1]);
  });
  it('moves with the arrow keys, and with Shift changes its size', () => {
    assert.deepEqual(keyOnBox(box, 'ArrowRight', false), [0.41, 0.4, 0.61, 0.8]);
    assert.deepEqual(keyOnBox(box, 'ArrowUp', true), [0.4, 0.4, 0.6, 0.79]);
    assert.equal(keyOnBox(box, 'Tab', false), null);
  });
  it('is over the picture, not over the bars beside it', () => {
    assert.deepEqual(pictureIn({ width: 1600, height: 900 }, { width: 900, height: 900 }), { left: 350, top: 0, width: 900, height: 900 });
    assert.deepEqual(pictureIn({ width: 1600, height: 900 }, { width: 0, height: 0 }), { left: 0, top: 0, width: 1600, height: 900 });
  });
  it('has a time in either digits, of a second to ten minutes', () => {
    assert.deepEqual(['3:05', '٣:٠٥', '1:02:03', '45', '3:5', 'x', ''].map(parseClock), [185_000, 185_000, 3_723_000, 45_000, null, null, null]);
    assert.deepEqual([fits(0, 999), fits(0, 1000), fits(0, 600_000), fits(0, 600_001), fits(5000, 1000), fits(null, 5)], [false, true, true, false, false, false]);
  });
});

describe('the page of a case', () => {
  const page = async () => renderStatic((await resolveServer(await CasePage({ params: Promise.resolve({ id: 'c2' }) }))) as React.ReactElement, locale);
  it('switched off: says so, and asks for no case', async () => {
    overview = null;
    assert.match(plain(await page()), /switched off, so there is nothing to decide here/);
    assert.deepEqual(calls, []);
  });
  it('one that is not there is "not found", and one that did not load says that', async () => {
    for (const status of [404, 400]) {
      one = new AdminApiError('no', status);
      await assert.rejects(page(), (error: Error & { digest?: string }) => /404|NOT_FOUND/.test(`${error.digest} ${error.message}`));
    }
    for (const error of [new AdminApiError('no', 403), new Error('away')]) {
      one = error;
      const html = await page();
      assert.match(html, /women-error/);
      assert.doesNotMatch(html, /women-off|women-case/);
    }
    one = new AdminApiError('no', 403, 'senior_only', undefined, undefined, { reason: 'senior_only' });
    assert.match(plain(await page()), /Only a senior reviewer can open this\./);
  });
  it('plays what the case says everybody sees, and can be worked on when that could not be told', async () => {
    one = VIDEO;
    const html = await page();
    assert.match(html, /data-testid="video-player"/);
    assert.deepEqual(calls, [['case', 'c2']], 'nothing else is asked for, as a reviewer may not');
    for (const preview of [null, undefined]) {
      one = { ...VIDEO, preview };
      const without = await page();
      assert.match(without, /video-no-preview/);
      assert.match(without, /women-person-blur/);
    }
  });
});

describe('what is changed and not saved', () => {
  const clock = (ms: number) => `${ms}`;
  const [A, B, C]: { fromMs: number; toMs: number; box: Box }[] = [0, 1, 2].map((n) => ({ fromMs: n * 1000, toMs: 9000, box: [0, 0, 0.5, 0.5] as Box })) as never;
  const sent = (marks: { fromMs: number | null }[]) => marks.map((m) => m.fromMs);
  it('goes on over the boxes that are saved now', () => {
    const mine = marksOf([A!, B!], clock);
    assert.equal(marksChanged(mine, [A!, B!]), false);
    assert.deepEqual(sent(rebaseMarks(mine, [A!, B!], [B!, C!], clock)), [1000, 2000], 'nothing was changed here: as it is saved');
    const moved = mine.map((m, i) => (i ? m : { ...m, fromMs: 500 }));
    const added = [...moved, { ...mine[0]!, key: 7, saved: null, fromMs: 7000 }];
    assert.deepEqual(sent(rebaseMarks(added, [A!, B!], [A!, B!, C!], clock)), [500, 1000, 2000, 7000]);
    assert.deepEqual(sent(rebaseMarks(added, [A!, B!], [], clock)), [500, 7000], 'theirs went, and what was worked on here did not');
    assert.deepEqual(sent(rebaseMarks(mine.slice(1), [A!, B!], [A!, B!], clock)), [1000], 'what was removed here stays away');
    const keys = rebaseMarks(added, [A!, B!], [A!, A!, B!, C!], clock).map((m) => m.key);
    assert.equal(new Set(keys).size, keys.length);
  });
  it('is kept of people who are still the same', () => {
    const [p, q] = VIDEO.video!.people as [BlurPerson, BlurPerson];
    assert.deepEqual(keptChoices({ 1: false, 2: true }, [p, q], [{ ...p, blurred: false }, { ...q, fromMs: 1 }]), { 1: false });
  });
});

describe('the case', () => {
  let page: Awaited<ReturnType<typeof mount>>;
  let dom: ReturnType<typeof openDom>;
  const open = async (detail: BlurCaseView) => { dom = openDom(); page = await mount(element(detail)); };
  afterEach(async () => { await page?.unmount(); dom?.window.close(); });
  const text = () => plain(page.container.innerHTML);
  /** The player has loaded: from now on there is a picture to draw on */
  const loaded = async (more: { width?: number; duration?: number } = {}) => {
    const video = page.container.querySelector('video')!;
    Object.defineProperties(video, { videoWidth: { value: more.width ?? 1600, configurable: true }, videoHeight: { value: 900, configurable: true }, duration: { value: more.duration ?? 760.5, configurable: true } });
    await React.act(async () => video.dispatchEvent(new window.Event('loadedmetadata')));
    return video;
  };
  const press = (selector: string) => React.act(async () => page.container.querySelector<HTMLElement>(selector)!.click());

  it('a picture: the clear one is not on the page until somebody asks for it', async () => {
    await open(PICTURE);
    assert.match(text(), /The owner says: there is no woman in it\./);
    assert.doesNotMatch(page.container.innerHTML, /clear\.jpg/);
    assert.deepEqual(calls, []);
    answer = { ok: true, data: { url: 'https://m.test/clear.jpg' } };
    const frame = () => page.q('women-clear')!.className.includes('min-h-48');
    assert.equal(frame(), true, 'room for the button');
    await page.click('women-look');
    assert.deepEqual(calls, [['look', 'c1']]);
    assert.equal(frame(), false, 'as high as the picture, with no band above and below it');
    assert.match(page.container.innerHTML, /clear\.jpg/);
    assert.match(text(), /It is recorded that you looked/);
    await page.click('women-change');
    await page.click('women-keep');
    assert.deepEqual(calls.slice(1), [['decide', 'c1', { decision: 'show', version: 3 }], ['decide', 'c1', { decision: 'keep', version: 3 }]]);
  });
  it('one that everybody sees clearly can be blurred, one that waits for its check not yet', async () => {
    await open({ ...PICTURE, shown: 'none', requests: [{ want: 'blur', owner: false, at: 1, atMs: null }] });
    assertNoElement(page.q('women-look'), 'there is no other picture to look at');
    await page.click('women-change');
    assert.deepEqual(calls, [['decide', 'c1', { decision: 'blur', version: 3 }]]);
    await page.render(element({ ...PICTURE, shown: 'waiting' }));
    assert.ok(page.q('women-not-yet') && !page.q('women-change') && !page.q('women-keep'));
  });
  it('after a decision it can be undone for ten minutes, and nothing else is decided before that', async () => {
    await open({ ...PICTURE, status: 'decided', decision: 'show', shown: 'none', decidedAt: Date.now(), applied: 'done', tellsOwner: true, version: 4 });
    assert.match(text(), /Everyone sees this picture clearly now\. You can undo this for 10 minutes; then the owner is told\./);
    assertNoElement(page.q('women-change'));
    await page.click('women-undo');
    assert.deepEqual(calls, [['undo', 'c1', 4]]);
    await page.render(element({ ...PICTURE, status: 'decided', decision: 'show', shown: 'none', decidedAt: Date.now() - 601_000, applied: 'done', version: 4 }));
    assertNoElement(page.q('women-undo'));
    assert.ok(page.q('women-change'), 'it is decided again instead');
  });
  it('says who decided and who looked, by name', async () => {
    await open({ ...PICTURE, log: [{ ...KEEP, actorName: 'Amina' }, { ...KEEP, action: 'looked', actorName: null }] });
    assert.match(page.q('women-history')!.textContent!, /An admin.*Amina/s, 'never an id or an address');
    assert.ok(!page.q('women-history')!.textContent!.includes('mod-2'));
  });
  it('what was decided before and is blurred still can only be changed', async () => {
    await open({ ...PICTURE, status: 'decided', decision: 'keep', decidedAt: Date.now() - 601_000, applied: 'due' });
    assert.match(text(), /Saved\. It is being carried out now\./);
    assert.ok(page.q('women-change'));
    assertNoElement(page.q('women-keep'));
  });
  it('what was refused stays on the page, also when the case is a newer one', async () => {
    await open(PICTURE);
    answer = { ok: false, status: 409, reason: 'changed' };
    await page.click('women-change');
    await page.render(element({ ...PICTURE, version: 4 }));
    assert.match(text(), /Something new came in about this picture meanwhile\. Look at it again, then decide\./, 'nobody decided');
    assert.ok(routerCalls.length > 0, 'and it is read again');
    await page.render(element({ ...PICTURE, version: 5, log: [KEEP] }));
    assert.match(text(), /Somebody else decided about this a moment ago\. Look at it again\./);
  });
  it('a video: only who was changed is sent, and nothing before Save, which ends the page', async () => {
    await open(VIDEO);
    assert.match(text(), /A viewer: a woman is not blurred, at 3:05\./);
    assert.equal((page.q('women-save') as HTMLButtonElement).disabled, true);
    await press('[data-n="2"] [data-testid="women-person-blur"]');
    assert.deepEqual(calls, []);
    assert.deepEqual(saveEndsPageProblems(page.container), []);
    await page.click('women-save');
    assert.deepEqual(calls, [['decide', 'c2', { decision: 'people', version: 3, people: { people: [{ n: 2, show: false }], marks: [] } }]]);
  });
  it('a missed woman is marked where the video stands, and moved without a mouse', async () => {
    await open(VIDEO);
    const video = await loaded();
    video.pause = () => undefined;
    video.currentTime = 185.4;
    await page.click('women-mark-add');
    assert.deepEqual([page.q<HTMLInputElement>('women-mark-from')!.value, page.q<HTMLInputElement>('women-mark-to')!.value], ['3:05', '3:15']);
    const box = page.q('women-box')!;
    assert.ok(document.getElementById(box.getAttribute('aria-describedby')!)!.textContent!.includes('Arrow keys move the box'));
    await React.act(async () => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    await page.type('women-mark-to', '3');
    assert.ok(page.q('women-mark-bad') && (page.q('women-save') as HTMLButtonElement).disabled);
    await page.type('women-mark-to', '٤:٠٥');
    await page.click('women-save');
    assert.deepEqual(calls, [['decide', 'c2', { decision: 'people', version: 3, people: { people: [], marks: [{ fromMs: 185_000, toMs: 245_000, box: [0.36, 0.15, 0.66, 0.85] }] } }]]);
  });
  it('while there is a box the browser\'s controls are off the picture, and play, pause and the time are under it', async () => {
    await open(VIDEO);
    const video = await loaded();
    let paused = true;
    Object.defineProperties(video, { paused: { get: () => paused } });
    const turn = (to: boolean) => { paused = to; video.dispatchEvent(new window.Event(to ? 'pause' : 'play')); };
    video.pause = () => turn(true);
    video.play = async () => turn(false);
    assert.equal(video.controls, true);
    assertNoElement(page.q('women-play-bar'));
    await page.click('women-mark-add');
    assert.equal(video.controls, false, 'they would cover the lower part, and the corner of a box there');
    assert.ok(!page.q('women-play-bar')!.closest('.relative')?.querySelector('video'), 'under the picture, not on it');
    assert.equal(page.q('women-play')!.textContent, 'Play');
    await page.click('women-play');
    assert.deepEqual([paused, page.q('women-play')!.textContent], [false, 'Pause']);
    await page.click('women-play');
    assert.equal(paused, true);
    const seek = page.q<HTMLInputElement>('women-seek')!;
    assert.deepEqual([seek.max, seek.disabled, seek.getAttribute('aria-label')], ['760', false, 'Time in the video']);
    await page.type('women-seek', '185');
    await at(video, video.currentTime);
    assert.deepEqual([video.currentTime, page.q('women-time')!.textContent, seek.getAttribute('aria-valuetext')], [185, '3:05', '3:05']);
    await page.click('women-mark-remove');
    assert.equal(video.controls, true, 'no box any more');
    assertNoElement(page.q('women-play-bar'));
    await page.render(element(withVideo({ marks: [{ fromMs: 0, toMs: 5000, box: [0, 0, 0.5, 0.5] }] }, { status: 'decided', decision: 'people', decidedAt: Date.now(), applied: 'done', version: 4 })));
    assertNoElement(page.q('women-play-bar'), 'only Undo now, so there is no box on it');
    assert.equal(page.container.querySelector('video')!.controls, true);
  });
  /** The video goes on to this second */
  const at = (video: HTMLVideoElement, seconds: number) => React.act(async () => { video.currentTime = seconds; video.dispatchEvent(new window.Event('timeupdate')); });
  it('somebody, and a marked place, is outlined only where the video shows them', async () => {
    await open(withVideo({ marks: [{ fromMs: 60_000, toMs: 70_000, box: [0, 0, 0.5, 0.5] }] }));
    const video = await loaded();
    video.pause = () => undefined;
    await press('[data-n="2"] [data-testid="women-person-see"]');
    assert.equal(video.currentTime, 200);
    assert.ok(page.q('women-person-box'));
    assertNoElement(page.q('women-box'));
    await at(video, 65);
    assertNoElement(page.q('women-person-box'));
    assert.ok(page.q('women-box'));
  });
  it('a box is drawn and saved only while there is a picture, also when the video appears, fails or comes back later', async () => {
    const without = { ...VIDEO, preview: null };
    await open(without);
    const add = () => page.q<HTMLButtonElement>('women-mark-add')!;
    const save = () => page.q<HTMLButtonElement>('women-save')!;
    assert.equal(add().disabled, true);
    const why = () => document.getElementById(add().getAttribute('aria-describedby')!)!.textContent!;
    assert.match(why(), /only while the video shows its picture\. Press “Show the video clearly” first\.$/, 'the one thing here that brings it');
    assert.equal(page.q('women-look')!.textContent, 'Show the video clearly');
    await page.render(element(VIDEO));
    assert.equal(add().disabled, true, 'it has not loaded');
    await loaded();
    assert.equal(add().disabled, false);
    assertNoElement(page.q('women-no-picture'));
    await at(await loaded(), 65);
    await page.click('women-mark-add');
    assert.ok(page.q('women-box'), 'over a video that was not there at first');
    assert.equal(page.q<HTMLInputElement>('women-seek')!.disabled, false);
    assert.equal(save().disabled, false);
    await page.render(element({ ...without, version: 4 }));
    assertNoElement(page.q('women-box'));
    assert.deepEqual([save().disabled, add().disabled, page.q<HTMLInputElement>('women-mark-from')!.value], [true, true, '1:05']);
    await press('[data-n="2"] [data-testid="women-person-blur"]');
    assert.equal(save().disabled, true, 'the box would go along');
    await page.click('women-mark-remove');
    assert.equal(save().disabled, false, 'people are changed without a picture');
    await page.render(element({ ...without, version: 5, video: { ...VIDEO.video!, marks: [{ fromMs: 200_000, toMs: 205_000, box: [0, 0, 0.5, 0.5] }] } }));
    assert.deepEqual([page.q<HTMLButtonElement>('women-play')!.disabled, page.q<HTMLInputElement>('women-seek')!.disabled], [true, true]);
    await page.render(element({ ...VIDEO, version: 5, video: { ...VIDEO.video!, marks: [{ fromMs: 200_000, toMs: 205_000, box: [0, 0, 0.5, 0.5] }] } }));
    await loaded();
    assert.deepEqual([page.q<HTMLButtonElement>('women-play')!.disabled, page.q<HTMLInputElement>('women-seek')!.disabled], [false, false], 'the bar belongs to the new one');
    // Another element in its place: the layer, the time and the bar belong to that one
    await page.render(element({ ...VIDEO, version: 6 }));
    await at(await loaded(), 200);
    await page.click('women-mark-add');
    assert.equal(page.q<HTMLInputElement>('women-mark-from')!.value, '3:20');
    assert.ok(page.q('women-box'));
  });
  it('says what brings the picture: Play on a player that is slow, and nothing where nothing does', async () => {
    await open(VIDEO);
    const video = await loaded();
    const wait = window.setTimeout;
    window.setTimeout = ((run: () => void, ms?: number) => wait.call(window, run, ms === 5000 ? 0 : ms)) as typeof window.setTimeout;
    try {
      Object.defineProperty(video, 'videoWidth', { value: 0, configurable: true });
      await React.act(async () => void video.dispatchEvent(new window.Event('emptied')));
      await React.act(async () => new Promise((done) => wait.call(window, done, 20)));
      assert.match(page.q('women-no-picture')!.textContent!, /its picture\. If it does not, press Play\.$/);
    } finally {
      window.setTimeout = wait;
    }
    answer = { ok: true, data: { playUrl: null, sources: [] } };
    await page.render(element({ ...VIDEO, preview: null, version: 4 }));
    await page.click('women-look');
    assertNoElement(page.q('women-look'));
    assert.match(page.q('women-no-picture')!.textContent!, /shows its picture\. ?$/);
  });
  it('a player that gave up is no picture either, and "Try again" gets a new address of the clear one without losing a box', async () => {
    answer = { ok: true, data: { playUrl: null, sources: [] } };
    await open(VIDEO);
    await at(await loaded(), 65);
    await page.click('women-mark-add');
    const fail = async () => React.act(async () => { page.container.querySelector('video')!.dispatchEvent(new window.Event('error')); });
    await fail();
    assert.ok(page.q('video-preview-failed'));
    assertNoElement(page.q('women-box'));
    assert.match(page.q('women-no-picture')!.textContent!, /its picture\. Press “Try again” on the video\.$/);
    assert.equal(page.q('video-try-again')!.textContent, 'Try again');
    assert.equal(page.q<HTMLButtonElement>('women-save')!.disabled, true);
    await page.click('video-try-again');
    assert.deepEqual([calls, routerCalls], [[], ['refresh']], 'what everybody sees comes with the page');
    assertNoElement(page.q('video-preview-failed'));
    // The clear one
    let n = 0;
    (window as unknown as { Hls: unknown }).Hls = class { static Events = { ERROR: 'e' }; static isSupported = () => true; on(_: string, cb: (e: string, d: object) => void) { broken = () => cb('e', { fatal: true, response: { code: 403 } }); } loadSource(url: string) { asked.push(url); } attachMedia() {} destroy() {} };
    let broken = () => {};
    const asked: string[] = [];
    answer = { ok: true, get data() { return { playUrl: `https://m.test/${++n}.m3u8`, sources: [] }; } };
    await page.click('women-look');
    await React.act(async () => broken());
    assert.ok(page.q('video-preview-failed'));
    await page.click('video-try-again');
    assert.deepEqual([calls.map((c) => c[0]), routerCalls.length], [['look', 'look'], 1]);
    assert.equal(asked.at(-1), 'https://m.test/2.m3u8');
    assert.equal(asked.filter((url) => url.endsWith('/1.m3u8')).length, 1, 'the dead address is not tried a second time');
    assertNoElement(page.q('video-preview-failed'));
    assert.equal(page.q<HTMLInputElement>('women-mark-from')!.value, '1:05');
  });
  /** A page that is read again only when the test says so, as from a slow server */
  const openSlow = async (first: BlurCaseView) => {
    const real = testRouter.refresh;
    let arrive = (_: BlurCaseView) => {};
    const Slow = () => {
      const [now, setNow] = React.useState<BlurCaseView | Promise<BlurCaseView>>(first);
      testRouter.refresh = () => { routerCalls.push('refresh'); React.startTransition(() => setNow(new Promise<BlurCaseView>((resolve) => { arrive = resolve; }))); };
      return React.createElement(BlurCase, { detail: now instanceof Promise ? React.use(now) : now });
    };
    dom = openDom();
    page = await mount(React.createElement(Slow));
    return { arrive: (next: BlurCaseView) => React.act(async () => arrive(next)), end: () => { testRouter.refresh = real; } };
  };
  it('a second press before the page was read again sends nothing, and nobody is told that somebody else decided', async () => {
    const slow = await openSlow(PICTURE);
    try {
      await page.click('women-change');
      assert.equal(page.q<HTMLButtonElement>('women-change')!.disabled, true, 'until the new version is here');
      await page.click('women-change');
      await page.click('women-keep');
      assert.deepEqual(calls, [['decide', 'c1', { decision: 'show', version: 3 }]]);
      await slow.arrive({ ...PICTURE, version: 4, status: 'decided', decision: 'show', decidedAt: Date.now(), shown: 'none', applied: 'done', log: [{ ...KEEP, action: 'show' }] });
      assert.equal(page.q<HTMLButtonElement>('women-undo')!.disabled, false);
      assertNoElement(page.q('women-refused'), 'it was decided here');
      answer = { ok: false, status: 409, reason: 'changed' };
      await page.click('women-undo');
      assertNoElement(page.q('women-refused'), 'not said before it is known what changed');
      assert.equal(page.q<HTMLButtonElement>('women-undo')!.disabled, true);
    } finally { slow.end(); }
  });
  const edit = async () => {
    await at(await loaded(), 65);
    await page.click('women-mark-add');
    await press('[data-n="2"] [data-testid="women-person-blur"]');
  };
  const draft = () => [page.q<HTMLInputElement>('women-mark-from')?.value, page.container.querySelector('[data-n="2"] [data-testid="women-person-blur"]')?.getAttribute('aria-pressed')];
  it('a report while somebody works on a video loses nothing, and Save goes on with the new version', async () => {
    await open(VIDEO);
    await edit();
    answer = { ok: false, status: 409, reason: 'changed' };
    await page.click('women-save');
    const reported = { ...VIDEO, version: 4, log: [{ ...KEEP, action: 'looked' }], requests: [...VIDEO.requests, { want: 'blur' as const, owner: false, at: 2, atMs: 300_000 }], video: { ...VIDEO.video!, people: VIDEO.video!.people.map((p) => ({ ...p })) } };
    await page.render(element(reported));
    assert.match(text(), /Something new came in about this video meanwhile\. What you changed is still here/);
    assert.doesNotMatch(text(), /Somebody else decided/);
    assertNoElement(page.q('women-kept'));
    assert.deepEqual(draft(), ['1:05', 'true']);
    answer = { ok: true, data: {} };
    await page.click('women-save');
    assert.deepEqual(calls.at(-1), ['decide', 'c2', { decision: 'people', version: 4, people: { people: [{ n: 2, show: false }], marks: [{ fromMs: 65_000, toMs: 75_000, box: [0.35, 0.15, 0.65, 0.85] }] } }]);
  });
  it('when somebody else decided it says so, and what was changed here is kept over it until it is saved or dropped', async () => {
    await open(VIDEO);
    await edit();
    const theirs = { ...VIDEO, version: 4, status: 'decided' as const, decision: 'people' as const, log: [{ ...KEEP, action: 'people' }], video: { ...VIDEO.video!, marks: [{ fromMs: 60_000, toMs: 80_000, box: [0, 0, 0.5, 0.5] as Box }] } };
    await page.render(element({ ...theirs, decidedAt: Date.now() }));
    assert.match(text(), /Somebody else decided about this a moment ago/, 'also when nothing was refused yet');
    assert.match(page.q('women-kept')!.textContent!, /You can go on with it when the time for an undo is over/);
    await page.render(element({ ...theirs, decidedAt: Date.now() - 601_000, version: 5 }));
    assert.match(page.q('women-kept')!.textContent!, /on top of what was decided/);
    assert.equal(page.container.querySelectorAll('[data-testid="women-mark"]').length, 2, 'theirs and the one from here');
    assert.equal(draft()[1], 'true');
    await page.click('women-kept-drop');
    assertNoElement(page.q('women-kept'));
    assert.deepEqual([draft(), page.q<HTMLButtonElement>('women-save')!.disabled], [['1:00', 'false'], true]);
  });
  it('a video that is not public is played only when somebody asks for it, which is recorded', async () => {
    answer = { ok: true, data: { playUrl: null, sources: [] } };
    await open({ ...VIDEO, preview: null, shown: 'clear' });
    await page.click('women-look');
    assert.deepEqual(calls, [['look', 'c2']]);
    await page.render(element({ ...VIDEO, shown: 'clear', encode: 'e2' }));
    assertNoElement(page.q('women-look'), 'everybody sees it clearly already');
  });
  it('another file begins again, and says what became of the changes', async () => {
    await open(VIDEO);
    await edit();
    await page.render(element({ ...VIDEO, version: 4, file: 'f2', encode: 'e2' }));
    assert.match(text(), /This is another file now\. What you had changed here and not saved is gone\./);
    assert.deepEqual(draft(), [undefined, 'false']);
  });
  it('the clear version goes as soon as what everybody sees may be another one, and not for a report', async () => {
    answer = { ok: true, data: { playUrl: null, sources: [] } };
    for (const [name, next] of Object.entries({ decided: { log: [KEEP] }, encoded: { encode: 'e2' }, file: { file: 'f2', encode: 'e2' }, made: { applied: 'done' }, shown: { shown: 'clear' } } satisfies Record<string, Partial<BlurCaseView>>)) {
      await open(VIDEO);
      await page.click('women-look');
      assert.match(text(), /It is recorded that you looked/);
      await page.render(element({ ...VIDEO, version: 4, requests: [] }));
      assert.match(text(), /It is recorded that you looked/, 'a report');
      await page.render(element({ ...VIDEO, version: 5, ...next }));
      assert.doesNotMatch(text(), /It is recorded that you looked/, name);
      assert.match(text(), /What everyone sees/, name);
      await page.unmount();
    }
    await open(VIDEO);
  });
  it('Save is off again when a box was added and removed, and a time after the end is named as that', async () => {
    await open(VIDEO);
    const save = () => page.q<HTMLButtonElement>('women-save')!.disabled;
    await at(await loaded(), 65);
    await page.click('women-mark-add');
    assert.equal(save(), false);
    await page.click('women-mark-remove');
    assert.equal(save(), true);
    await page.click('women-mark-add');
    await page.type('women-mark-from', '12:41');
    await page.type('women-mark-to', '12:50');
    assert.match(page.q('women-mark-bad')!.textContent!, /The video is only 12:40 long\. Set an earlier time\./);
    assert.equal(save(), true);
    await page.type('women-mark-from', '12:39');
    assertNoElement(page.q('women-mark-bad'));
    answer = { ok: false, status: 409, reason: 'past_end' };
    await page.click('women-save');
    assert.match(page.q('women-refused')!.textContent!, /after the end of the video/);
  });
  it('the label of a box is beside it where there is room, and a move with the keys is said', async () => {
    const marks = ([[0.1, 0.4, 0.3, 0.6], [0.7, 0, 0.8, 0.3], [0, 0, 1, 1], [0, 0, 0.1, 0.96]] as Box[]).map((box) => ({ fromMs: 0, toMs: 5000, box }));
    await open(withVideo({ marks }));
    const video = await loaded();
    const rect = () => ({ left: 0, top: 0, width: 1600, height: 900 }) as DOMRect;
    video.getBoundingClientRect = rect;
    video.closest('.relative')!.parentElement!.parentElement!.getBoundingClientRect = rect;
    await loaded();
    const box = page.container.querySelectorAll<HTMLElement>('[data-testid="women-box"]');
    assert.deepEqual([...box].map((b) => b.querySelector<HTMLElement>('[data-side]')!.dataset.side), ['bottom-full', 'top-full', 'top-0', 'top-0'], 'the last one has room for the label or the handle below it, not for both');
    assert.equal(box[1]!.querySelector<HTMLElement>('[data-side]')!.style.marginTop, '16px', 'the label begins under the handle');
    assert.ok(box[1]!.querySelector('[data-side]')!.className.includes('end-0'), 'it does not leave the picture at the right');
    assert.equal(box[0]!.getAttribute('role'), 'application', 'else a screen reader takes the arrow keys');
    await React.act(async () => box[0]!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    assert.equal(page.q('women-box-said')!.textContent, 'Box 1: 11% from the left, 40% from the top, 20% wide, 20% high.');
  });
  it('the handle is outside the box, 44 pixels for a finger, and does not go past the player', async () => {
    const marks = ([[0.1, 0.1, 0.2, 0.2], [0, 0, 1, 1], [0.1, 0.1, 0.99, 0.5]] as Box[]).map((box) => ({ fromMs: 0, toMs: 5000, box }));
    await open(withVideo({ marks }));
    const video = await loaded();
    const rect = () => ({ left: 0, top: 0, width: 1600, height: 900 }) as DOMRect;
    video.getBoundingClientRect = rect;
    video.closest('.relative')!.parentElement!.parentElement!.getBoundingClientRect = rect;
    await loaded();
    const px = (style: CSSStyleDeclaration, ...names: ('left' | 'top' | 'width' | 'height' | 'marginLeft' | 'marginTop')[]) => names.map((name) => parseFloat(style[name]) || 0);
    const grips = [...page.container.querySelectorAll<HTMLElement>('[data-corner]')];
    for (const grip of grips) {
      assert.deepEqual([grip.style.left, grip.style.top, grip.style.width, grip.style.height], ['100%', '100%', '44px', '44px']);
      const dot = grip.firstElementChild as HTMLElement;
      const [inX, inY] = px(grip.style, 'marginLeft', 'marginTop');
      assert.deepEqual(px(dot.style, 'left', 'top', 'width', 'height'), [0 - inX!, 0 - inY!, 16, 16], 'the dot begins where the box ends');
      assert.ok(dot.className.includes('pointer-events-none'), 'else a press on it moves the box');
    }
    assert.deepEqual(grips.map((grip) => px(grip.style, 'marginLeft', 'marginTop')), [[0, 0], [-28, -28], [-12, 0]]);
  });
  it('a box is dragged as far as the pointer went over the picture, its corner changes its size, and no other box goes along', async () => {
    await open(withVideo({ marks: [{ fromMs: 0, toMs: 5000, box: [0.1, 0.1, 0.3, 0.3] }, { fromMs: 0, toMs: 5000, box: [0.5, 0.5, 0.8, 0.8] }] }));
    const video = await loaded();
    video.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 900 }) as DOMRect;
    await React.act(async () => video.dispatchEvent(new window.Event('loadedmetadata')));
    const boxes = () => [...page.container.querySelectorAll<HTMLElement>('[data-testid="women-box"]')];
    for (const box of boxes()) box.setPointerCapture = () => undefined;
    const point = (el: Element, type: string, clientX: number, clientY: number) => React.act(async () => el.dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX, clientY })));
    await point(boxes()[0]!, 'pointerdown', 200, 100);
    await point(boxes()[1]!, 'pointermove', 400, 400);
    await point(boxes()[0]!, 'pointermove', 360, 190);
    await point(boxes()[0]!, 'pointerup', 360, 190);
    await point(boxes()[0]!, 'pointermove', 900, 800);
    await point(boxes()[1]!.querySelector('[data-corner]')!, 'pointerdown', 1280, 720);
    await point(boxes()[1]!, 'pointermove', 1120, 810);
    await page.click('women-save');
    assert.deepEqual((calls[0]![2] as { people: { marks: { box: Box }[] } }).people.marks.map((m) => m.box), [[0.2, 0.2, 0.4, 0.4], [0.5, 0.5, 0.7, 0.9]]);
  });
  it('"No woman in this video" shows everybody, and goes as soon as one is blurred again', async () => {
    await open(withVideo({ marks: [{ fromMs: 0, toMs: 5000, box: [0, 0, 0.5, 0.5] }] }));
    await loaded();
    await page.click('women-nobody-all');
    assertNoElement(page.q('women-marks'));
    assertNoElement(page.q('women-box'), 'nor is its box on the video');
    await page.click('women-save');
    await loaded();
    await page.click('women-nobody-all');
    await press('[data-n="2"] [data-testid="women-person-blur"]');
    assert.equal(page.q('women-nobody-all')!.getAttribute('aria-pressed'), 'false');
    await page.click('women-save');
    assert.deepEqual(calls.map((c) => c[2]), [
      { decision: 'show', version: 3 },
      { decision: 'people', version: 3, people: { people: [{ n: 1, show: true }, { n: 2, show: false }], marks: [{ fromMs: 0, toMs: 5000, box: [0, 0, 0.5, 0.5] }] } },
    ]);
  });
  it('a check that was given up says why: try again, mark places, or leave the video as it is', async () => {
    for (const [check, words] of [['long', /too long for the monthly limit/], ['failed', /The check of this video failed/]] as const) {
      await open(withVideo({ check, people: [] }, { shown: 'clear' }));
      assert.match(text(), words);
      assert.doesNotMatch(text(), /The check found no woman/);
      assertNoElement(page.q('women-look'), 'everybody sees it clearly already');
      for (const id of ['women-again', 'women-mark-add', 'women-keep']) assert.ok(page.q(id), id);
      answer = { ok: true, data: { now: 'long' } };
      await page.click('women-again');
      assert.match(text(), /still takes longer than the monthly limit allows/);
      assert.equal(routerCalls.length, 0);
      answer = { ok: true, data: { now: 'waiting' } };
      await page.click('women-again');
      assert.match(text(), /It is in line again/);
      assert.ok(routerCalls.length > 0);
      routerCalls.length = 0;
      await page.unmount();
    }
    await open(withVideo({ check: 'waiting', people: [] }));
    assert.match(text(), /It is next in line; come back when it is done/);
    for (const id of ['women-save', 'women-keep', 'women-mark-add']) assertNoElement(page.q(id), id);
  });
  it('says what became of a decision about a video, and tells of the owner only when they will be told then', async () => {
    const decided = { status: 'decided', decision: 'people', decidedAt: Date.now(), tellsOwner: true } as const;
    await open(withVideo({}, { ...decided, applied: 'waits' }));
    assert.match(text(), /We are making the new version\. Until it is ready, viewers go on seeing what they see now\. You can undo this for 10 minutes\./);
    for (const id of ['women-save', 'women-person', 'women-mark-add']) assertNoElement(page.q(id), id);
    await page.render(element(withVideo({ failed: true }, { ...decided, applied: 'failed' })));
    assert.match(text(), /The new version could not be made/);
    assert.ok(page.q('women-again'));
    await page.render(element(withVideo({}, { ...decided, applied: 'done' })));
    assert.match(text(), /The new version is ready, and viewers see it now\. You can undo this for 10 minutes; then the owner is told\./);
  });
});
