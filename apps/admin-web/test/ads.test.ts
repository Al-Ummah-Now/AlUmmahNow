/** The Ads page as an admin uses it (docs/features/ads.md): who sees it, the list, and a form that loses nothing. */
import { stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { AD_ID, AD_LINK_PROBLEMS, AD_PRIORITY_LABELS, AD_VIDEO, AdInputSchema, type AdView } from '@al-ummah/shared-types';
import { navAccessFor } from '../src/lib/nav-access-for';
import { visibleItems } from '../src/components/shell/nav-model';
import { createTranslator } from '../src/i18n/translate';
import arMessages from '../src/i18n/messages/ads.ar';
import enMessages from '../src/i18n/messages/ads.en';
import { detailValue } from '../src/components/audit/audit-model';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';
import { resolveServer } from './support/server-page';

const t = { en: createTranslator('en'), ar: createTranslator('ar') };
let role = 'admin';
let locale: 'en' | 'ar' = 'en';
let calls: [string, ...unknown[]][] = [];
let api: Record<string, (...args: never[]) => Promise<unknown>> = {};
let prepared: unknown = null;
let featuresFail = false;

stubModule('../../src/lib/api/ads', new Proxy({ __esModule: true } as Record<string, unknown>, {
  get: (target, key: string) => (key in target ? target[key] : async (...args: unknown[]) => {
    calls.push([key, ...args]);
    return (api[key] as (...a: unknown[]) => Promise<unknown>)(...args);
  }),
}));
stubModule('../../src/lib/api/features', {
  listFeatures: async () => {
    if (featuresFail) throw new Error('down');
    return { items: [{ key: 'ads', enabled: false, effective: false, canToggle: true, version: 1, pending: null }] };
  },
  setFeature: async (...args: unknown[]) => { calls.push(['setFeature', ...args]); return { ok: true, data: { enabled: true, version: 2 } }; },
});
stubModule('../../src/lib/ads/media-file', { prepareAdMedia: async () => prepared });
stubModule('@/i18n/server', { getI18n: async () => ({ t: t[locale], locale }) });
stubModule('@/lib/auth', { getAdminSession: async () => ({ user: { role, id: 'bilal' } }) });

const ID = `adc_${'c'.repeat(32)}`;
const ad: AdView = { id: ID, on: true, media: { image: 'https://images.example/ads/a.jpg', video: null }, name: 'Dalw Water', link: 'https://www.dalw.example/wells', surfaces: ['home'], firstDay: '2027-01-05', lastDay: '2027-02-04', priority: 'high', shown: 1204, opened: 31 };
const files = () => ({ image: new File(['i'], 'ad.jpg', { type: 'image/jpeg' }), video: null as File | null });

let dom: JSDOM;
let page: Awaited<ReturnType<typeof mount>> | null = null;
const realFetch = globalThis.fetch;
before(() => { dom = openDom(); Object.assign(URL, { revokeObjectURL: () => undefined }); });
after(() => { dom.window.close(); globalThis.fetch = realFetch; });
beforeEach(() => {
  [role, locale, calls, featuresFail] = ['admin', 'en', [], false];
  prepared = { media: { image: 'blob:picture', video: null }, files: files() };
  api = { getAds: async () => [ad], getNoAds: async () => false, saveAd: async () => ({ ok: true, data: { ad } }), turnAd: async () => ({ ok: true, data: { ad } }), deleteAd: async () => ({ ok: true, data: { id: ID } }) };
});
afterEach(async () => { await page?.unmount(); page = null; });

const show = async (node: React.ReactNode) => {
  await page?.unmount();
  page = await mount(React.createElement(React.Fragment, null, await resolveServer(node)), locale);
};
const open = async () => show(await (await import('../src/app/(protected)/ads/page')).default());
const q = <T extends HTMLElement = HTMLElement>(id: string) => page!.q<T>(id);
const text = (id: string) => q(id)?.textContent ?? null;
const choose = async () => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'well.png')], configurable: true });
  await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
};
const save = () => page!.submit(q('ad-form'));
const sent = () => calls.filter(([name]) => name === 'saveAd').map(([, id, form]) => ({ id, ad: JSON.parse(String((form as FormData).get('ad'))), image: (form as FormData).get('image') !== null, video: (form as FormData).get('video') !== null }));

describe('the Ads page', () => {
  it('is for admins and super admins; anyone else reads one sentence and nothing is loaded', async () => {
    const sees = (r: string) => visibleItems(navAccessFor(r)).some((i) => i.href === '/ads');
    assert.deepEqual(['super_admin', 'admin', 'moderator', 'content_reviewer'].map(sees), [true, true, false, false]);
    role = 'moderator';
    for (locale of ['en', 'ar'] as const) {
      await open();
      assert.equal(document.body.textContent, t[locale]('ads.noAccess'));
    }
    assert.deepEqual(calls, []);
  });

  it('shows each ad with everything about it, in both languages', async () => {
    for (locale of ['en', 'ar'] as const) {
      await open();
      const row = text('ads-table')!;
      for (const part of ['Dalw Water', '/wells', locale === 'en' ? 'Home' : 'الرئيسية', AD_PRIORITY_LABELS.high[locale], locale === 'en' ? '1,204' : '١٢٠٤']) assert.ok(row.includes(part), `${locale} ${part}: ${row}`);
      assert.doesNotMatch(row, /2027-01-05/);
    }
  });

  it('says when the ads could not be read; without the switch they still show', async () => {
    featuresFail = true;
    await open();
    assert.ok(q('ads-table') && !q('ads-switch'));
    api.getAds = async () => { throw new Error('down'); };
    await open();
    assert.ok(q('ads-load-error') && !q('ad-new'), 'never as if there were none');
    api.getAds = async () => [];
    await open();
    assert.ok(document.body.textContent!.includes(t.en('ads.empty')));
  });

  it('one press turns an ad off; a refusal says why', async () => {
    await open();
    await page!.click('ad-on');
    assert.deepEqual(calls.at(-1), ['turnAd', ID, false]);
    api.turnAd = async () => ({ ok: false, status: 400, code: 'invalid_request', fields: { lastDay: 'dates_over' } });
    await page!.click('ad-on');
    assert.equal(text('ads-feedback'), enMessages.problems.dates_over);
  });

  it('deletes only after a question', async () => {
    await open();
    await page!.click('ad-delete');
    assert.ok(!calls.some(([n]) => n === 'deleteAd'));
    await page!.click('ad-delete-confirm');
    assert.deepEqual(calls.at(-1), ['deleteAd', ID]);
  });

  it('"Show ads" is never turned on unasked', async () => {
    await open();
    await page!.click('ads-switch');
    await page!.click('ads-on-cancel');
    assert.ok(!calls.some(([n]) => n === 'setFeature'));
    await page!.click('ads-switch');
    await page!.click('ads-on-confirm');
    assert.deepEqual(calls.at(-1), ['setFeature', 'ads', true, 1]);
  });
});

describe('the form', () => {
  it('a new ad: media and a link are enough, and the server accepts what is sent', async () => {
    await open();
    await page!.click('ad-new');
    await save();
    assert.equal(text('ad-problem-media'), enMessages.problems.required);
    assert.equal(sent().length, 0);
    await choose();
    assertNoElement(q('ad-problem-media'));
    await page!.type('ad-link-url', ' https://www.dalw.example/wells ');
    assert.ok(text('ad-preview')!.includes('dalw.example') && !text('ad-preview')!.includes('www.'));
    await save();
    const [first] = sent();
    assert.deepEqual([first!.id, first!.image, first!.video], [null, true, false]);
    const input = AdInputSchema.parse(first!.ad);
    assert.match(input.id, AD_ID);
    assert.deepEqual({ ...input, id: 0 }, { id: 0, link: 'https://www.dalw.example/wells', surfaces: ['home', 'watch'], firstDay: null, lastDay: null, priority: 'normal' });
    assertNoElement(q('ad-form'), 'saved and closed');
  });

  it('a refused link is one sentence under its field, nothing typed is lost, and the next save is the same ad', async () => {
    for (locale of ['en', 'ar'] as const) {
      calls = [];
      api.saveAd = async () => ({ ok: false, status: 400, code: 'invalid_request', fields: { link: 'unreachable' } });
      await open();
      await page!.click('ad-new');
      await choose();
      await page!.type('ad-link-url', 'https://dalw.example/x');
      await save();
      assert.equal(text('ad-problem-link'), t[locale]('ads.problems.unreachable'));
      assert.ok(!text('ad-feedback'), 'said once');
      assert.equal(q<HTMLInputElement>('ad-link-url')!.value, 'https://dalw.example/x');
      assert.equal(q('ad-link-url')!.getAttribute('aria-invalid'), 'true');
      await save();
      const [a, b] = sent();
      assert.deepEqual([b!.ad.id, b!.image], [a!.ad.id, true]);
    }
  });

  it('a file the server refuses is said at the file, also with a code and no field', async () => {
    api.saveAd = async () => ({ ok: false, status: 400, code: 'invalid_video' });
    await open();
    await page!.click('ad-new');
    await choose();
    await save();
    assert.equal(text('ad-problem-media'), enMessages.problems.invalid_video);
  });

  it('a file that can not be used is refused at once and the one before stays', async () => {
    await open();
    await page!.click('ad-edit');
    prepared = { problem: 'image_small' };
    await choose();
    assert.match(text('ad-problem-media')!, /at least 640 by 360/);
    assert.ok(q('ad-preview')!.querySelector(`img[src="${ad.media.image}"]`));
  });

  it('an edit without a new file sends none, keeps the name, and says that saving turns it on when it is off', async () => {
    await open();
    await page!.click('ad-edit');
    assert.ok(text('ad-preview')!.includes('Dalw Water'));
    assert.ok(!text('ad-form')!.includes(enMessages.form.turnsOn));
    await save();
    assert.deepEqual(sent(), [{ id: ID, ad: { id: ID, link: ad.link, surfaces: ['home'], firstDay: ad.firstDay, lastDay: ad.lastDay, priority: 'high' }, image: false, video: false }]);
    api.getAds = async () => [{ ...ad, on: false }];
    await open();
    await page!.click('ad-edit');
    assert.ok(text('ad-form')!.includes(enMessages.form.turnsOn));
  });

  it('a save without an answer: the session ended, or try again; what was typed stays', async () => {
    api.saveAd = async () => { throw new TypeError('Failed to fetch'); };
    for (const [answer, expected] of [[{ type: 'opaqueredirect' }, enMessages.errors.signed_out], [{ type: 'basic', ok: true }, enMessages.errors.failed]] as const) {
      globalThis.fetch = (async () => answer) as unknown as typeof fetch;
      await open();
      await page!.click('ad-edit');
      await page!.type('ad-link-url', 'https://dalw.example/new');
      await save();
      assert.equal(text('ad-feedback'), expected);
      assert.equal(q<HTMLInputElement>('ad-link-url')!.value, 'https://dalw.example/new');
    }
  });
});

describe('a video or channel without ads', () => {
  it('the switch is for who manages ads, and is left out when it can not be read', async () => {
    const { NoAdsCard } = await import('../src/components/ads/NoAdsCard');
    const card = (type: 'video' | 'channel') => show(React.createElement(NoAdsCard as never, { type, id: 'x1' }));
    api.setNoAds = async (...args: unknown[]) => ({ ok: true, data: { excluded: args[2] } });
    for (const type of ['video', 'channel'] as const) {
      await card(type);
      await page!.click('no-ads-switch');
      assert.deepEqual(calls.at(-1), ['setNoAds', type, 'x1', true]);
      assert.equal(q('no-ads-switch')!.getAttribute('aria-checked'), 'true');
    }
    api.getNoAds = async () => { throw new Error('down'); };
    await card('video');
    assertNoElement(q('no-ads'));
    role = 'moderator';
    calls = [];
    await card('video');
    assertNoElement(q('no-ads'));
    assert.equal(calls.length, 0);
  });
});

describe('the audit log', () => {
  it('an ad’s change reads as the form shows it', () => {
    const at = (locale: 'en' | 'ar', key: string, value: unknown) => detailValue(key, value, t[locale], { action: 'ads.edit', locale });
    assert.deepEqual(['en', 'ar'].map((l) => at(l as 'en', 'surfaces', ['home', 'watch'])), ['Home, Video page', 'الرئيسية، صفحة المرئي']);
    assert.deepEqual([at('en', 'priority', 'high'), at('en', 'firstDay', '2027-01-05'), at('en', 'lastDay', null), at('en', 'problem', 'unreachable'), at('en', 'media', `/ads/${'ab12cd'.padEnd(32, '0')}.jpg`), at('en', 'link', ad.link)], ['High', 'Jan 5, 2027', t.en('content.none'), enMessages.problems.unreachable, 'ab12cd', ad.link]);
  });
});

describe('words', () => {
  const src = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

  it('every reason a save can be refused for has a sentence', () => {
    const codes = [...AD_LINK_PROBLEMS, 'other_domain', 'not_public', 'dns_failed', 'too_many_redirects', 'unreachable', 'dates_over', 'required', 'image_small', 'image_size', 'invalid_image', 'invalid_video', 'video_size', 'video_long'];
    const schema = [...src('../../../packages/shared-types/src/ads-input.ts').matchAll(/message: '([a-z_]+)'/g)].map((m) => m[1]!);
    for (const code of [...codes, ...schema]) assert.ok(Object.hasOwn(enMessages.problems, code) && Object.hasOwn(arMessages.problems, code), code);
  });

  it('the sizes in the sentences are the real ones', () => {
    assert.match(t.en('ads.problems.video_size'), new RegExp(`\\b${AD_VIDEO.maxBytes / 1024 / 1024} MB`));
    assert.match(t.en('ads.problems.video_long'), new RegExp(`\\b${AD_VIDEO.maxSeconds} seconds`));
    assert.match(t.en('ads.form.mediaHelp'), new RegExp(`\\b${AD_VIDEO.maxSeconds} seconds`));
  });

  it('the preview says what the website’s card says', () => {
    const site = src('../../web/src/lib/ads/text.ts');
    for (const label of [enMessages.form.label, arMessages.form.label]) assert.ok(site.includes(`label: '${label}'`), label);
  });
});

it('every window opens in the middle or at an edge it names: the style reset takes the browser’s own centring away', () => {
  const dir = new URL('../src/', import.meta.url);
  const sources = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
  const lost = sources.filter((f) => [...readFileSync(new URL(f, dir), 'utf8').matchAll(/<dialog\s[\s\S]*?className=(?:"([^"]*)"|\{([^}]*)\})/g)].some((m) => !/\b(?:m|ms|me|mx)-auto\b|\bfixed\b/.test(m[1] ?? m[2]!)));
  assert.deepEqual(lost, []);
  // `w-full` with a greatest width of its own loses the browser's margin on a phone
  const wide = sources.filter((f) => /<dialog\s[^>]*?className="[^"]*\bw-full max-w-(?!full)/.test(readFileSync(new URL(f, dir), 'utf8').replaceAll('=>', '')));
  assert.deepEqual(wide, []);
});
