/**
 * The kids check in the admin (owner 2026-12-23): the video's page shows the state, the reasons and their evidence,
 * and offers what a person may do; a refusal says why; a child safety item shows no content. On Categories, a name
 * about children with the switch off asks once, and either answer saves what the admin said.
 */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { KIDS_CHECK_STATES, kidsReasonText } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { visibleSubPages, type NavAccess } from '../src/components/shell/nav-model';
import { dropBubbles, renderStatic, withI18n } from './support/render';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

const calls: unknown[][] = [];
let answers: unknown[] = [];
const stub = (name: string) => async (...args: unknown[]) => {
  calls.push([name, ...args]);
  return answers.length > 1 ? answers.shift() : answers[0];
};
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/kids-check'), { decideKidsCheck: stub('decide'), moveOutOfKids: stub('move'), removeKidsMark: stub('unmark'), recheckKids: stub('recheck') });
stubModule(require.resolve('../src/lib/api/categories'), { createVideoCategory: stub('create'), updateVideoCategory: stub('update'), reorderVideoCategories: stub('reorder') });
const { KidsCheckItem } = require('../src/app/(protected)/moderation/review/kids/[id]/KidsCheckItem') as typeof import('../src/app/(protected)/moderation/review/kids/[id]/KidsCheckItem');
const { CategoriesAdmin } = require('../src/app/(protected)/categories/CategoriesAdmin') as typeof import('../src/app/(protected)/categories/CategoriesAdmin');

const KIDS_NO_SPEECH = kidsReasonText('no_speech');
const CATEGORIES = [
  { value: 'islamic_kids', label: { en: 'Kids', ar: 'الأطفال' }, retired: false, kids: true },
  { value: 'fiqh', label: { en: 'Fiqh', ar: 'الفقه' }, retired: false, kids: false },
  { value: 'old', label: { en: 'Old', ar: 'قديم' }, retired: true, kids: false },
];
const DETAIL = {
  videoId: 'v1', channelId: 'c1', category: 'islamic_kids', state: 'not_suitable' as const, waitReason: null, needsDecision: true, contentKey: 'key1',
  reasons: [
    { code: 'violence' as const, level: 'clear' as const, source: 'transcript' as const, quote: 'he drew the sword', atMs: 65_000 },
    { code: 'no_transcript' as const, level: 'possible' as const },
  ],
  checked: { text: true, picture: false, transcript: true, frames: 2, captionsBy: 'creator' as const },
  model: 'm', decidedBy: 'ai' as const, decidedUser: null, decidedAt: 1_766_000_000_000, askedAt: 1_766_000_100_000, attempts: 1,
  log: [{ at: 1_766_000_000_000, event: 'started', detail: 'attempt 1' }, { at: 1_766_000_000_500, event: 'decided', detail: 'not_suitable' }],
  lastError: null, nextAt: null, updatedAt: 1_766_000_000_000,
  video: { title: 'A story', titleLocalized: { ar: 'قصة' }, description: 'D', descriptionLocalized: null, tags: ['one', 'two'], thumbnailUrl: null, duration: 120, category: 'islamic_kids', kidsCategory: true, marked: true, ageRestricted: false },
  channelName: 'My channel', decidedName: null, restricted: false, held: false, categories: CATEGORIES,
  history: [{ action: 'kids_recheck', actorId: 'u1', actorName: 'Amina', at: '2026-12-23T12:00:00.000Z', details: null }],
};
const item = (extra: object = {}, transcriptHref: string | null = null) => React.createElement(KidsCheckItem, { detail: { ...DETAIL, ...extra } as never, media: { playUrl: 'https://x/p.m3u8', videoUrl: null }, videoPage: true, transcriptHref });
const plain = (html: string) => dropBubbles(html).split(/<[^>]*>/).join(' ').replace(/\s+/g, ' ');
const button = (html: string, id: string) => new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`).exec(html)?.[0] ?? null;

describe('the words', () => {
  it('names every state in both languages, never as a person when it was the check', () => {
    for (const s of KIDS_CHECK_STATES) for (const m of [en, ar]) assert.ok((m.kidsCheck.state as Record<string, string>)[s], s);
  });

  it('is a tab of Videos in review, for reviewers too', () => {
    const reviewer: NavAccess = { contact: false, processing: false, errors: false, manageUsers: false, staleUploads: false, media: false, ops: false, reviewOnly: true };
    assert.deepEqual(visibleSubPages('/moderation/review', reviewer).map((p) => p.href), ['/moderation/review', '/moderation/review/kids', '/moderation/review/women']);
  });
});

describe('one video', () => {
  it('shows why, with the words and the time, in the admin’s language and digits', () => {
    const html = renderStatic(item(), 'en');
    assert.match(plain(html), /Violence or frightening content/);
    assert.match(html, /data-testid="kids-reason-quote"[^>]*><bdi>he drew the sword/);
    assert.match(plain(html), /1:05/);
    assert.match(plain(html), /The creator’s own captions/);
    assert.match(plain(html), /The creator asked for another look/);
    const arabic = plain(renderStatic(item(), 'ar'));
    assert.match(arabic, /عنف أو محتوى مخيف/);
    assert.match(arabic, /١:٠٥/);
    assert.match(arabic, /قصة/);
  });

  it('offers only categories that are not for kids and not retired', () => {
    const html = renderStatic(item(), 'en');
    assert.doesNotMatch(html, /value="islamic_kids"/);
    assert.doesNotMatch(html, /value="old"/);
  });

  it('a mark cannot be removed while the category is for kids, and says so', () => {
    assert.match(button(renderStatic(item(), 'en'), 'kids-unmark')!, / disabled/);
    const free = renderStatic(item({ video: { ...DETAIL.video, category: 'fiqh', kidsCategory: false } }), 'en');
    assert.doesNotMatch(button(free, 'kids-unmark')!, / disabled/);
    assert.equal(button(renderStatic(item({ video: { ...DETAIL.video, marked: false } }), 'en'), 'kids-unmark'), null);
  });

  it('every reason has its words in both languages, the new ones too', () => {
    const cases = {
      no_frames: [/Too few pictures from inside the video/, /الصور من داخل المرئي غير كافية/],
      frames_unreadable: [/Some pictures from inside the video could not be read/, /تعذّرت قراءة بعض الصور من داخل المرئي/],
      dub_unread: [/an added audio track could not be read in full/, /مسار صوتي مضاف/],
      unreadable_answer: [/gave no answer that could be read, so a person must watch it/, /لم يعطِ الفحص إجابة يمكن قراءتها/],
      duration_unknown: [/length is not known/, /مدة المرئي غير معروفة/],
      age_restricted: [/The video is age-restricted/, /المرئي مقيّد بالعمر/],
    };
    for (const [code, [english, arabic]] of Object.entries(cases)) {
      const reasons = [{ code, level: 'possible' }];
      assert.match(plain(renderStatic(item({ reasons }), 'en')), english!);
      assert.match(plain(renderStatic(item({ reasons }), 'ar')), arabic!);
    }
    assert.match(plain(renderStatic(item({ checked: { ...DETAIL.checked, frames: 0 } }), 'en')), /No pictures from inside the video/);
  });

  it('a check whose answer could not be read ends with a person, and its step says so in words', () => {
    const log = [{ at: 1, event: 'started', detail: 'attempt 4' }, { at: 2, event: 'read' }, { at: 3, event: 'unreadable' }, { at: 4, event: 'decided', detail: 'needs_person' }];
    for (const [lang, m] of [['en', en], ['ar', ar]] as const) {
      const html = renderStatic(item({ state: 'needs_person', reasons: [{ code: 'unreadable_answer', level: 'possible' }], log }), lang);
      const step = /data-event="unreadable"[^>]*>(.*?)<\/p>/s.exec(html)?.[1];
      assert.equal(plain(step!).trim(), m.kidsCheck.log.unreadable);
      assert.ok(plain(html).includes(m.kidsCheck.stateText.needs_person));
      assert.doesNotMatch(html, /data-testid="kids-(reason-level|last-error)"/);
    }
  });

  it('says how plain a thing it saw was, never "possibly" about a fact', () => {
    const levels = (html: string) => [...html.matchAll(/data-testid="kids-reason-level"[^>]*>([^<]*)</g)].map((m) => m[1]);
    assert.deepEqual(levels(renderStatic(item(), 'en')), [en.kidsCheck.level.clear]);
    assert.deepEqual(levels(renderStatic(item({ reasons: [{ code: 'transcript_failed', level: 'possible' }, { code: 'child_safety', level: 'possible' }] }), 'ar')), []);
    assert.deepEqual(levels(renderStatic(item({ reasons: [{ code: 'advertising', level: 'possible' }] }), 'ar')), [ar.kidsCheck.level.possible]);
  });

  it('a transcript in which nothing is said is not the same as no transcript', () => {
    const read = (code: string, lang: 'en' | 'ar') => plain(renderStatic(item({ reasons: [{ code, level: 'possible' }], checked: { ...DETAIL.checked, transcript: false, captionsBy: undefined } }), lang));
    for (const [lang, m] of [['en', en], ['ar', ar]] as const) {
      assert.ok(read('no_speech', lang).includes(m.kidsCheck.read.noSpeech));
      assert.ok(!read('no_speech', lang).includes(m.kidsCheck.read.noCaptions));
      assert.ok(read('no_transcript', lang).includes(m.kidsCheck.read.noCaptions));
    }
  });

  describe('its transcript', () => {
    const at = 1_766_000_000_000;
    const JOB = '/operations/caption-jobs?filter=all';
    const links = (html: string) => (html.match(/<a[^>]*data-testid="kids-transcript-job"[^>]*>/g) ?? []).map((a) => /href="([^"]*)"/.exec(a)![1]!.replaceAll('&amp;', '&'));
    const waiting = { state: 'waiting', waitReason: 'transcript', transcriptJob: 'job1', reasons: [], checked: null, needsDecision: false, decidedAt: null, log: [{ at, event: 'started' }, { at, event: 'transcript_wait', detail: 'job1' }] };

    it('waiting for it is its own state, says what happens next, and links to the caption job from the state and the step', () => {
      const html = renderStatic(item(waiting, JOB), 'en');
      assert.match(html, /Waiting for its transcript/);
      assert.match(plain(html), /not published, and its creator does not see it\. The check goes on by itself/);
      assert.deepEqual(links(html), [JOB, JOB]);
      assert.ok(button(html, 'kids-suitable'), 'a person may decide meanwhile');
      const arabic = renderStatic(item(waiting, JOB), 'ar');
      assert.match(arabic, /بانتظار تفريغ الكلام/);
      assert.match(plain(arabic), /فلا يُنشر ولا يراه صاحب القناة/);
      assert.deepEqual(links(renderStatic(item(waiting), 'en')), [], 'no link for someone who cannot open it');
    });

    it('in line for one: says so, and there is no job to link to yet', () => {
      const html = renderStatic(item({ ...waiting, transcriptJob: null, log: [{ at, event: 'transcript_line' }] }), 'en');
      assert.match(plain(html), /in line to have what is said written down, a few videos at a time/);
      assert.match(plain(html), /Waiting in line for a transcript/);
      assert.deepEqual(links(html), []);
    });

    it('waiting for anything else is not called that', () => {
      assert.doesNotMatch(renderStatic(item({ ...waiting, waitReason: 'budget', log: [] }), 'en'), /Waiting for its transcript/);
    });

    it('failed, off, or nothing said: a person sees which, in both languages', () => {
      const cases: Array<[object, RegExp, RegExp]> = [
        [{ reasons: [{ code: 'transcript_failed', level: 'possible' }], log: [{ at, event: 'transcript_failed', detail: 'job1' }] }, /Its transcript could not be made/, /تعذّر تفريغ الكلام/],
        [{ reasons: [{ code: 'no_transcript', level: 'possible' }], log: [{ at, event: 'transcript_off', detail: 'switched_off' }] }, /Transcription is off on the Features page/, /التفريغ النصي متوقف في صفحة الميزات/],
        [{ reasons: [{ code: 'no_transcript', level: 'possible' }], log: [{ at, event: 'transcript_off', detail: 'too_long' }] }, /longer than the limit in the caption settings/, /أطول من الحد في إعدادات الترجمة النصية/],
        [{ reasons: [{ code: 'no_speech', level: 'possible' }], log: [] }, new RegExp(KIDS_NO_SPEECH.en), new RegExp(KIDS_NO_SPEECH.ar)],
      ];
      for (const [extra, english, arabic] of cases) {
        assert.match(plain(renderStatic(item({ state: 'needs_person', ...extra }), 'en')), english);
        assert.match(plain(renderStatic(item({ state: 'needs_person', ...extra }), 'ar')), arabic);
      }
      assert.ok(links(renderStatic(item({ state: 'needs_person', ...cases[0]![0] }, JOB), 'en')).length > 0);
    });
  });

  it('an age-restricted video cannot be called suitable, and the page says why; nothing was read, so no list of that', () => {
    const extra = { video: { ...DETAIL.video, ageRestricted: true }, reasons: [{ code: 'age_restricted', level: 'clear' }], checked: { text: false, picture: false, transcript: false, frames: 0 }, model: null };
    const html = renderStatic(item(extra), 'en');
    assert.match(button(html, 'kids-suitable')!, / disabled/);
    assert.doesNotMatch(button(html, 'kids-not-suitable')!, / disabled/);
    assert.match(plain(html), /age-restricted, so it cannot be suitable for kids/);
    assert.doesNotMatch(html, /data-testid="kids-checked"/);
    assert.doesNotMatch(button(renderStatic(item(), 'en'), 'kids-suitable')!, / disabled/);
  });

  it('a video whose record is damaged still has its page', () => {
    const html = renderStatic(item({ video: null, state: 'failed', reasons: [], checked: null, lastError: 'damaged' }), 'en');
    assert.match(button(html, 'kids-suitable')!, / disabled/);
    assert.doesNotMatch(button(html, 'kids-recheck')!, / disabled/);
    assert.match(plain(html), /stored details could not be read/);
  });

  it('a video sent to child safety shows no content and no actions to others', () => {
    const html = renderStatic(item({ restricted: true, reasons: [{ code: 'child_safety', level: 'possible' }], log: [] }), 'en');
    assert.match(html, /data-testid="kids-restricted"/);
    for (const id of ['kids-suitable', 'kids-not-suitable', 'kids-recheck']) assert.equal(button(html, id), null, id);
    assert.doesNotMatch(html, /<video|kids-description/);
  });

  it('a senior reviewer of such a video gets the actions, and no picture here', () => {
    const html = renderStatic(item({ held: true, reasons: [{ code: 'child_safety', level: 'possible' }] }), 'en');
    assert.match(html, /data-testid="kids-held"/);
    assert.ok(button(html, 'kids-suitable'));
    assert.match(html, /kids-description/);
    assert.doesNotMatch(html, /<video|data-testid="kids-restricted"/);
  });
});

describe('in the browser', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLDialogElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLInputElement', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    const dialog = dom.window.HTMLDialogElement.prototype as unknown as { showModal: () => void; close: () => void };
    dialog.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    dialog.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls.length = 0;
    routerCalls.length = 0;
  });

  async function mount(el: React.ReactElement) {
    const { createRoot } = await import('react-dom/client');
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    await React.act(async () => root.render(withI18n(el, 'en')));
    const q = <T extends HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
    return {
      q,
      click: (id: string) => React.act(async () => q(id)!.click()),
      type: (id: string, value: string) =>
        React.act(async () => {
          const input = q<HTMLInputElement>(id)!;
          Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
          input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        }),
      done: async () => {
        await React.act(async () => root.unmount());
        container.remove();
      },
    };
  }

  it('a decision names the content it was made on; a conflict says so and reads the video again', async () => {
    answers = [{ ok: false, status: 409, error: 'x', code: 'kids_changed_since' }];
    const page = await mount(item());
    await page.click('kids-suitable');
    assert.deepEqual(calls, [['decide', 'v1', true, 'key1']]);
    assert.match(page.q('kids-action-error')!.textContent!, /changed after you opened/);
    assert.deepEqual(routerCalls, ['refresh']);
    await page.done();
  });

  it('a video that is no longer for kids goes back to the list', async () => {
    answers = [{ ok: true, data: null }];
    const page = await mount(item({ video: { ...DETAIL.video, category: 'fiqh', kidsCategory: false } }));
    await page.click('kids-unmark');
    assert.deepEqual(calls, [['unmark', 'v1']]);
    assert.ok(routerCalls.some((c) => String(c).startsWith('push')), JSON.stringify(routerCalls));
    await page.done();
  });

  const list = { categories: [{ value: 'fiqh', label: { en: 'Fiqh', ar: 'الفقه' }, hint: '', position: 10, retired: false, kids: false, videoCount: 2, updatedAt: null }], limits: { label: 60, hint: 400, max: 100 }, canManage: true };
  const created = { ok: true, data: { category: { ...list.categories[0], value: 'stories_for_kids', label: { en: 'Stories for kids', ar: 'قصص للأطفال' }, kids: true } } };

  for (const [answer, sent] of [['yes', { kids: true }], ['no', { kids: false, kidsAnswered: true }]] as const) {
    it(`a name about children asks once; "${answer}" saves that`, async () => {
      answers = [{ ok: false, status: 409, error: 'x', code: 'kids_question' }, created];
      const page = await mount(React.createElement(CategoriesAdmin, { initial: list, history: [] }));
      await page.click('category-add-open');
      await page.type('category-add-label-en', 'Stories for kids');
      await page.type('category-add-label-ar', 'قصص للأطفال');
      assert.equal(page.q('category-add-kids')!.getAttribute('aria-checked'), 'false', 'never set for them');
      await page.click('category-add-submit');
      assert.ok(page.q('category-add-kids-question'));
      assertNoElement(page.q('category-add-submit'), 'one way forward at a time');
      await page.click(`category-add-kids-question-${answer}`);
      const bodies = calls.map((c) => c[1] as Record<string, unknown>);
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0]!.kids, false);
      assert.deepEqual({ kids: bodies[1]!.kids, ...(bodies[1]!.kidsAnswered ? { kidsAnswered: true } : {}) }, sent);
      await page.done();
    });
  }

  it('turning the switch on for a category that has videos says what happens to them', async () => {
    const page = await mount(React.createElement(CategoriesAdmin, { initial: list, history: [] }));
    await page.click('category-edit-fiqh');
    assertNoElement(page.q('category-edit-kids-note'));
    await page.click('category-edit-kids');
    assert.match(page.q('category-edit-kids-note')!.textContent!, /will be checked/);
    await page.done();
  });
});
