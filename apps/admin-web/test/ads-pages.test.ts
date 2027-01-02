/** The Ads pages as an admin uses them (wiki AUN-ADS §5): who sees them, what an approver is shown, and a form that loses nothing. */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { AD_APPROVAL_CHECKS, AD_APPROVAL_CHECK_LABELS, AD_CAMPAIGN_ID, AD_VERSION_FIELD, type AdCampaignView, type AdRevisionView, type AdSponsorView, type WorkflowRequestView } from '@al-ummah/shared-types';
import { mount, openDom } from './support/dom';
import { assertNoElement, assertSameElement } from './support/elements';
import { resolveServer } from './support/server-page';
import { createTranslator } from '../src/i18n/translate';

const t = { en: createTranslator('en'), ar: createTranslator('ar') };
type Api = Record<string, (...args: never[]) => Promise<unknown>>;
let role = 'admin';
let locale: 'en' | 'ar' = 'en';
let user = 'bilal';
let api: Api = {};
let request: WorkflowRequestView | null = null;
let approved: unknown[][] = [];
/** What the form sent, in order. */
let calls: [string, ...unknown[]][] = [];

stubModule('../../src/lib/api/ads', new Proxy({ __esModule: true } as Record<string, unknown>, {
  get: (target, key: string) => (key in target ? target[key] : async (...args: unknown[]) => {
    calls.push([key, ...args]);
    if (!api[key]) return { ok: false, status: 500 };
    return (api[key] as (...a: unknown[]) => Promise<unknown>)(...args);
  }),
}));
stubModule('../../src/lib/api/features', { listFeatures: async () => ({ items: [{ key: 'ads', enabled: false, effective: false, canToggle: true, version: 1, pending: null }] }), setFeature: async (...args: unknown[]) => { calls.push(['setFeature', ...args]); return { ok: true, data: { enabled: true, version: 2 } }; } });
stubModule('../../src/lib/api/audit', { getNames: async () => ({ users: {}, items: {} }) });
stubModule('../../src/lib/api/workflows', {
  getWorkflowRequest: async () => request,
  approveWorkflowRequest: async (...args: unknown[]) => { approved.push(args); return { ok: true, data: {} }; },
  commentOnWorkflowRequest: async () => ({ ok: true }), rejectWorkflowRequest: async () => ({ ok: true }), retryWorkflowRequest: async () => ({ ok: true }), withdrawWorkflowRequest: async () => ({ ok: true }),
});
stubModule('@/i18n/server', { getI18n: async () => ({ t: t[locale], locale }) });
stubModule('@/lib/auth', { getAdminSession: async () => ({ user: { role, id: user } }) });
stubModule('@/lib/list/page-size-server', { tablePageSize: async () => 25 });

const sponsor = { id: 'ads_1', nameEn: 'Dalw Water Trust', nameAr: 'أمانة دلو للمياه', website: 'https://dalw.example', kind: 'sponsor', internalNote: null, refused: null, deletedAt: null, updatedAt: 's1' } as unknown as AdSponsorView;
const latest: AdRevisionView = {
  revision: 2,
  sponsor: { id: 'ads_1', nameEn: sponsor.nameEn, nameAr: sponsor.nameAr, kind: 'sponsor', website: sponsor.website },
  paidByEn: 'Wells Fund',
  paidByAr: 'صندوق الآبار',
  linkUrl: 'https://www.dalw.example/wells',
  imageKey: `/ads/${'a'.repeat(32)}.jpg`,
  imageUrl: 'https://images.example/new.jpg',
  texts: { en: { creativeId: 'adc_1', headline: 'Clean water', body: null, alt: 'A well' }, ar: { creativeId: 'adc_2', headline: 'ماء نظيف', body: 'نص', alt: 'بئر' } },
  surfaces: ['home'], platforms: ['web'], languages: ['en', 'ar'],
  firstDay: '2027-01-05', lastDay: '2027-02-04', startsAt: '2027-01-05T05:00:00.000Z', endsAt: '2027-02-05T05:00:00.000Z',
  weight: 2, createdBy: 'amal', createdAt: '2027-01-01T00:00:00.000Z',
};
const older: AdRevisionView = { ...latest, revision: 1, imageKey: `/ads/${'b'.repeat(32)}.jpg`, imageUrl: 'https://images.example/old.jpg', texts: { en: { creativeId: 'adc_0', headline: 'Old words', body: null, alt: 'A bucket' } } };
const ID = `adk_${'c'.repeat(32)}`;
const campaign = (change: Partial<AdCampaignView> = {}) =>
  ({ id: ID, sponsorId: 'ads_1', name: 'Winter wells', status: 'draft', state: 'draft', latest, approved: null, approvedRevision: null, requestId: null, stopped: null, link: { checkedAt: null, failures: 0, problem: null }, createdBy: 'amal', createdAt: 'c1', updatedAt: 'u1', deletedAt: null, ...change }) as AdCampaignView;

const TABS = ['page', 'sponsors/page', 'places/page', 'refused/page', 'history/page'];
const props = { params: Promise.resolve({ id: ID }), searchParams: Promise.resolve({}) };
let dom: JSDOM;
let page: Awaited<ReturnType<typeof mount>> | null = null;
before(() => {
  dom = openDom();
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} }, sessionStorage: dom.window.sessionStorage });
});
after(() => dom.window.close());
beforeEach(() => {
  role = 'admin';
  user = 'bilal';
  locale = 'en';
  calls = [];
  approved = [];
  routerCalls.length = 0;
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/ads/new');
  const list = { items: [], next: null };
  api = {
    getAdsState: async () => ({ canManage: true, switchOn: false, platforms: [] }),
    listAdCampaigns: async () => list, listAdSponsors: async () => list, listAdExclusions: async () => list, getAdsHistory: async () => ({ entries: [], names: {} }),
    listUsableSponsors: async () => [sponsor], getAdSponsor: async () => sponsor, getAdCampaign: async () => campaign(),
  };
});
afterEach(async () => {
  await page?.unmount();
  page = null;
});
const show = async (node: React.ReactNode) => {
  await page?.unmount();
  page = await mount(React.createElement(React.Fragment, null, await resolveServer(node)), locale);
  return page;
};
/** Opens a page at its address; `at`: another one, as Back can leave it */
const open = async (path: string, at = path.startsWith('ads/') ? `/${path.replace(/\/?page$/, '').replace('[id]', ID)}` : '/approvals/wfr_1') => {
  await page?.unmount();
  page = null;
  window.history.replaceState(null, '', at);
  const { default: Page } = (await import(`../src/app/(protected)/${path}`)) as { default: (p: typeof props) => Promise<React.ReactNode> };
  return show(await Page(props));
};
const q = <T extends HTMLElement = HTMLElement>(id: string) => page!.q<T>(id);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

describe('who sees the Ads pages', () => {
  it('a moderator with the address gets one sentence, from the layout, and no page loads anything', async () => {
    role = 'moderator';
    for (locale of ['en', 'ar'] as const) {
      const { default: Layout } = await import('../src/app/(protected)/ads/layout');
      await show(await Layout({ children: 'secret' }));
      assert.equal(document.body.textContent, t[locale]('ads.noAccess'));
    }
    for (const path of [...TABS, 'new/page', '[id]/page', '[id]/edit/page']) {
      await open(`ads/${path}`);
      assert.equal(page!.container.innerHTML, '', path);
    }
    assert.deepEqual(calls, []);
  });

  it('an admin gets each of them', async () => {
    for (const path of TABS) {
      await open(`ads/${path}`);
      assert.notEqual(page!.container.innerHTML, '', path);
    }
  });
});

describe('the tab row', () => {
  it('stays while the tabs change, and is not on the pages that are no tab', async () => {
    const { default: Layout } = await import('../src/app/(protected)/ads/layout');
    const at = async (path: string) => {
      const node = React.createElement(React.Fragment, null, await resolveServer(await Layout({ children: path })));
      await React.act(async () => window.history.replaceState(null, '', path));
      if (page) await page.render(node);
      else page = await mount(node);
      assert.ok(page.container.textContent!.endsWith(path), path);
      return page.container.querySelector('[data-testid="ads-new"]');
    };
    const first = await at('/ads');
    assert.ok(first);
    const row = page!.container.querySelector('nav');
    assert.ok(row);
    for (const path of ['/ads/sponsors', '/ads/places', '/ads/refused', '/ads/history']) {
      assertSameElement(await at(path), first, path);
      assertSameElement(page!.container.querySelector('nav'), row, path);
    }
    for (const path of ['/ads/new', `/ads/${ID}`, `/ads/${ID}/edit`]) assertNoElement(await at(path), path);
  });
});

describe('what an approver is shown', () => {
  const ask = (version: number | undefined, change: Partial<WorkflowRequestView> = {}) => {
    const label = { en: 'x', ar: 'x' };
    request = {
      id: 'wfr_1', type: 'ads.campaign.approve', domain: 'content', status: 'pending', target: { kind: 'ad-campaign', id: ID }, title: { en: 'Approve the ad', ar: 'الموافقة على الإعلان' }, reason: 'Agreed', proposedBy: 'amal', proposedAt: '2027-01-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z', approvalsNeeded: 1, approvalsCount: 0, version: 3, steps: [],
      fields: [...(version === undefined ? [] : [{ key: AD_VERSION_FIELD, label, kind: 'count', before: 1, after: version }]), { key: 'image', label, kind: 'text', before: older.imageUrl, after: latest.imageUrl }, { key: 'headlineEn', label, kind: 'text', before: 'Old words', after: 'Clean water' }],
      can: { approve: true, reject: true, withdraw: false, blocks: [] }, approvalChecks: AD_APPROVAL_CHECKS.map((key) => ({ key, label: AD_APPROVAL_CHECK_LABELS[key] })),
      ...change,
    } as unknown as WorkflowRequestView;
  };
  const tickAll = async () => { for (const key of AD_APPROVAL_CHECKS) await page!.click(`approval-check-${key}`); };

  it('the newest version in both languages, its whole picture beside the one people see now, who paid and whose site it is', async () => {
    for (locale of ['en', 'ar'] as const) {
      ask(2);
      api.getAdCampaign = async () => campaign({ approved: older, approvedRevision: 1, status: 'approved' });
      await open('approvals/[id]/page');
      assert.ok(q('ad-preview-en')!.textContent!.includes('Clean water') && q('ad-preview-ar')!.textContent!.includes('ماء نظيف'));
      const pictures = all('ad-whole-picture') as HTMLImageElement[];
      assert.deepEqual(pictures.map((p) => [p.src, p.getAttribute('width'), p.getAttribute('height')]), [[older.imageUrl, '1280', '720'], [latest.imageUrl, '1280', '720']]);
      assert.ok(pictures.every((p) => !/aspect-|object-/.test(p.className)), 'never cropped');
      assert.deepEqual(pictures.map((p) => p.closest('figure')!.querySelector('figcaption')!.textContent), [t[locale]('ads.facts.pictureNow'), t[locale]('ads.facts.pictureNew')]);
      assertNoElement(document.querySelector('[data-field="image"]'), 'pictures, not their addresses');
      const facts = q('ad-facts')!.textContent!;
      assert.ok(facts.includes(locale === 'ar' ? 'صندوق الآبار' : 'Wells Fund'), facts);
      assert.ok(facts.includes(t[locale]('ads.sponsors.kinds.sponsor')));
      assert.equal(q('ad-sponsor-site')!.getAttribute('href'), sponsor.website);
      await tickAll();
      await page!.click('approval-approve');
      await page!.click('approval-approve-confirm');
    }
    assert.equal(approved.length, 2);
  });

  it('one picture when it did not change, named for what it is', async () => {
    ask(2);
    api.getAdCampaign = async () => campaign({ approved: { ...older, imageKey: latest.imageKey } });
    await open('approvals/[id]/page');
    assert.equal(all('ad-whole-picture').length, 1);
    assert.ok(q('approval-ad')!.textContent!.includes('The whole picture'));
  });

  it('an ad that could not be read, is gone, or is another version: an error with Reload, and no way to approve', async () => {
    const cases: [string, number | undefined, () => Promise<AdCampaignView | null>][] = [
      ['unread', 2, async () => { throw new Error('down'); }],
      ['gone', 2, async () => null],
      ['newer', 1, async () => campaign()],
      ['older', 3, async () => campaign()],
      ['a request that names no version', undefined, async () => campaign()],
    ];
    for (const [name, version, read] of cases) {
      ask(version);
      api.getAdCampaign = read;
      await open('approvals/[id]/page');
      assertNoElement(q('approval-ad'), name);
      assertNoElement(q('approval-checks'), name);
      assert.equal(q<HTMLButtonElement>('approval-approve')!.disabled, true, name);
      assert.equal(q<HTMLButtonElement>('approval-reject')!.disabled, false, name);
      const again = q('approval-ad-missing')!.querySelector('button')!;
      await React.act(async () => again.click());
      assert.deepEqual(routerCalls.splice(0), ['refresh'], name);
    }
  });

  it('an ad that changes after the boxes were ticked can no longer be approved', async () => {
    ask(2);
    await open('approvals/[id]/page');
    await tickAll();
    assert.equal(q<HTMLButtonElement>('approval-approve')!.disabled, false);
    api.getAdCampaign = async () => campaign({ latest: { ...latest, revision: 3 } });
    const { default: Approval } = (await import('../src/app/(protected)/approvals/[id]/page')) as unknown as { default: (p: typeof props) => Promise<React.ReactNode> };
    await page!.render(React.createElement(React.Fragment, null, await resolveServer(await Approval(props))));
    assert.ok(q('approval-ad-missing'));
    assert.equal(q<HTMLButtonElement>('approval-approve')!.disabled, true);
  });

  it('a request of another kind, or one already decided, asks for no ad', async () => {
    for (const change of [{ type: 'billing.price.change', approvalChecks: [] }, { status: 'applied' }] as Partial<WorkflowRequestView>[]) {
      ask(undefined, change);
      await open('approvals/[id]/page');
      assertNoElement(q('approval-ad-missing'));
    }
    assert.ok(!calls.some(([name]) => name === 'getAdCampaign'));
  });
});

describe('a campaign’s own page', () => {
  const buttons = () => ['ad-send', 'ad-edit', 'ad-stop', 'ad-delete', 'ad-restore', 'ad-review'].filter((id) => q(id));
  it('offers what its state allows', async () => {
    const cases: [Partial<AdCampaignView>, string[]][] = [
      [{}, ['ad-send', 'ad-edit', 'ad-delete']],
      [{ state: 'pending', requestId: 'wfr_1' }, ['ad-review']],
      [{ state: 'showing', status: 'approved', approvedRevision: 2 }, ['ad-edit', 'ad-stop']],
      [{ state: 'scheduled', status: 'approved', approvedRevision: 2 }, ['ad-edit', 'ad-stop']],
      [{ state: 'showing', status: 'approved', approvedRevision: 1, approved: older }, ['ad-send', 'ad-edit', 'ad-stop']],
      [{ state: 'showing', status: 'approved', approvedRevision: 1, approved: older, requestId: 'wfr_1' }, ['ad-stop', 'ad-review']],
      [{ state: 'stopped', status: 'stopped', approvedRevision: 2, stopped: { at: 'x', by: 'amal', reason: 'Wrong day' } }, ['ad-send', 'ad-edit', 'ad-delete']],
      [{ state: 'ended', status: 'approved', approvedRevision: 2 }, ['ad-edit', 'ad-delete']],
      [{ deletedAt: '2027-01-01' }, ['ad-restore']],
    ];
    for (const [change, expected] of cases) {
      api.getAdCampaign = async () => campaign(change);
      await open('ads/[id]/page');
      assert.deepEqual(buttons(), expected, JSON.stringify(change));
    }
  });

  it('a refused sponsor: says so with the reason, and there is no Send', async () => {
    api.getAdSponsor = async () => ({ ...sponsor, refused: { at: 'x', by: 'amal', reason: 'Sells by pressure' } });
    await open('ads/[id]/page');
    assert.ok(q('ad-sponsor-refused')!.textContent!.includes('Sells by pressure'));
    assert.deepEqual(buttons(), ['ad-edit', 'ad-delete']);
  });

  it('a refused send says which thing is wrong with the ad', async () => {
    for (locale of ['en', 'ar'] as const) {
      api.proposeAdCampaign = async () => ({ ok: false, status: 400, code: 'ad_link_refused', fields: { linkUrl: 'other_domain' } });
      await open('ads/[id]/page');
      await page!.click('ad-send');
      await page!.type('ad-send-reason', 'Agreed');
      await page!.click('ad-send-confirm');
      assert.equal(q('ad-feedback')!.textContent, `${t[locale]('ads.errors.ad_link_refused')} ${t[locale]('ads.problems.other_domain')}`);
    }
  });

  it('an ended session says to sign in', async () => {
    api.proposeAdCampaign = async () => ({ ok: false, status: 401, error: 'Unauthorized' });
    await open('ads/[id]/page');
    await page!.click('ad-send');
    await page!.type('ad-send-reason', 'Agreed');
    await page!.click('ad-send-confirm');
    assert.match(q('ad-feedback')!.textContent!, /Sign in again/);
  });
});

describe('a change that gets no answer', () => {
  const realFetch = globalThis.fetch;
  after(() => { globalThis.fetch = realFetch; });
  it('says that the session ended when it did, and else to try again', async () => {
    const answers: [string, () => Promise<Response>, RegExp][] = [
      ['the middleware sends to /login', async () => ({ type: 'opaqueredirect' }) as Response, /Your session has ended/],
      ['signed in, and the action failed', async () => ({ type: 'basic', ok: true }) as Response, /Try again/],
      ['no network', async () => { throw new TypeError('Failed to fetch'); }, /Try again/],
    ];
    api.proposeAdCampaign = async () => { throw new TypeError('Failed to fetch'); };
    for (const [name, answer, expected] of answers) {
      const asked: unknown[][] = [];
      globalThis.fetch = (async (...args: unknown[]) => { asked.push(args); return answer(); }) as typeof fetch;
      await open('ads/[id]/page');
      await page!.click('ad-send');
      await page!.type('ad-send-reason', 'Agreed');
      await page!.click('ad-send-confirm');
      assert.match(q('ad-feedback')!.textContent!, expected, name);
      assert.deepEqual(asked, [[`/ads/${ID}`, { method: 'HEAD', redirect: 'manual', cache: 'no-store' }]], name);
    }
  });
});

describe('the campaign form', () => {
  const stored = (change: Partial<AdCampaignView> = {}, link = { seen: true }) => ({ ok: true, data: { campaign: campaign(change), link } });
  const value = (id: string) => q<HTMLInputElement>(id)!.value;
  const sent = (name: string) => calls.filter(([n]) => n === name);
  const save = () => page!.submit(q('ad-form'));
  const send = async (reason: string) => {
    await page!.click('ad-send');
    if (reason) await page!.type('ad-send-ask-reason', reason);
    await page!.click('ad-send-ask-confirm');
  };

  it('a save whose answer was lost, pressed again, is the same campaign, written over with the words of now', async () => {
    api.createAdCampaign = async () => { throw new Error('the network went away'); };
    await open('ads/new/page');
    await page!.type('ad-name', 'Wells');
    await save();
    assert.match(q('ad-feedback')!.textContent!, /Try again/);
    await page!.type('ad-name', 'Wells 2027');
    api.createAdCampaign = async () => ({ ok: true, data: { campaign: campaign({ updatedAt: 'u1' }), link: { seen: true }, repeated: true } });
    api.updateAdCampaign = async () => stored({ updatedAt: 'u2' });
    await save();
    const ids = sent('createAdCampaign').map(([, id]) => id as string);
    assert.equal(ids.length, 2);
    assert.match(ids[0]!, AD_CAMPAIGN_ID);
    assert.equal(ids[0], ids[1]);
    assert.deepEqual(sent('updateAdCampaign').map(([, , updatedAt, input]) => [updatedAt, (input as { name: string }).name]), [['u1', 'Wells 2027']]);
    assert.deepEqual(routerCalls, [`push /ads/${ID}`]);
  });

  it('another new campaign has another id', async () => {
    api.createAdCampaign = async () => ({ ok: false, status: 500 });
    for (let i = 0; i < 2; i++) {
      window.sessionStorage.clear();
      await open('ads/new/page');
      await save();
    }
    const ids = sent('createAdCampaign').map(([, id]) => id);
    assert.notEqual(ids[0], ids[1]);
  });

  it('leaving and coming back keeps what was typed, the id included, until it is saved', async () => {
    api.createAdCampaign = async () => ({ ok: false, status: 500 });
    await open('ads/new/page');
    assertNoElement(q('ad-unsaved'));
    await page!.type('ad-name', 'Wells');
    await page!.type('ad-headline-ar', 'ماء');
    await save();
    await open('ads/new/page');
    assert.deepEqual([value('ad-name'), value('ad-headline-ar')], ['Wells', 'ماء']);
    assert.ok(q('ad-unsaved'));
    await save();
    assert.equal(sent('createAdCampaign')[0]![1], sent('createAdCampaign')[1]![1]);
    api.createAdCampaign = async () => stored();
    await save();
    await open('ads/new/page');
    assert.equal(value('ad-name'), '', 'saved: nothing is left over');
    assertNoElement(q('ad-unsaved'));
  });

  it('Back to the page for a new campaign, after it was saved, opens its edit page and no empty form', async () => {
    api.createAdCampaign = async () => stored();
    await open('ads/new/page');
    await page!.type('ad-name', 'Winter wells');
    await save();
    assert.equal(window.location.pathname, `/ads/${ID}/edit`);
    routerCalls.length = 0;
    await open('ads/new/page', `/ads/${ID}/edit`);
    assertNoElement(q('ad-form'));
    assert.deepEqual(routerCalls, [`replace /ads/${ID}/edit`]);
  });

  it('another admin in the same tab gets an empty form, and the first one’s words wait for them', async () => {
    for (const path of ['ads/new/page', 'ads/[id]/edit/page']) {
      user = 'bilal';
      await open(path);
      const before = value('ad-name');
      await page!.type('ad-name', 'Bilal’s words');
      user = 'amal';
      await open(path);
      assert.equal(value('ad-name'), before, path);
      assertNoElement(q('ad-unsaved'), path);
      user = 'bilal';
      await open(path);
      assert.equal(value('ad-name'), 'Bilal’s words', path);
    }
  });

  it('Start over forgets what was typed', async () => {
    await open('ads/new/page');
    await page!.type('ad-name', 'Wells');
    await open('ads/new/page');
    await page!.click('ad-start-over');
    await page!.click('ad-start-over-confirm');
    assert.deepEqual(sent('createAdCampaign'), [], 'and saves nothing');
    await open('ads/new/page');
    assert.equal(value('ad-name'), '');
  });

  it('a fresh sign-in between saving and sending comes back to the saved campaign, its words and the reason', async () => {
    api.createAdCampaign = async () => stored();
    api.proposeAdCampaign = async () => { throw new Error('NEXT_REDIRECT'); };
    await open('ads/new/page');
    await page!.type('ad-name', 'Winter wells');
    await send('Agreed by phone');
    assert.equal(window.location.pathname, `/ads/${ID}/edit`);
    await open('ads/[id]/edit/page');
    api.updateAdCampaign = async () => stored({ updatedAt: 'u1' });
    api.proposeAdCampaign = async () => stored();
    await send('');
    assert.equal(sent('createAdCampaign').length, 1);
    assert.deepEqual(sent('proposeAdCampaign').map(([, ...args]) => args), [[ID, 2, 'Agreed by phone'], [ID, 2, 'Agreed by phone']]);
    await open('ads/new/page');
    assert.equal(value('ad-name'), '', 'and a new campaign starts empty');
  });

  it('a page that could not be read for us says so on the campaign’s page', async () => {
    api.createAdCampaign = async () => stored({}, { seen: false });
    api.proposeAdCampaign = async () => stored({});
    await open('ads/new/page');
    await send('Agreed');
    assert.deepEqual(routerCalls, [`push /ads/${ID}?link=unseen`]);
  });

  it('a conflict keeps the words and says to copy them, also after leaving', async () => {
    for (locale of ['en', 'ar'] as const) {
      api.updateAdCampaign = async () => ({ ok: false, status: 409, code: 'version_conflict' });
      api.getAdCampaign = async () => campaign();
      await open('ads/[id]/edit/page');
      await page!.type('ad-name', 'Mine');
      await save();
      assert.equal(q('ad-feedback')!.textContent, t[locale]('ads.form.conflict'));
      assert.ok(q('ad-unsaved')!.textContent!.includes(t[locale]('ads.form.conflictKept')));
      api.getAdCampaign = async () => campaign({ name: 'Theirs', updatedAt: 'u9' });
      await open('ads/[id]/edit/page');
      assert.equal(value('ad-name'), 'Mine');
      await save();
      assert.equal(sent('updateAdCampaign').at(-1)![2], 'u1', 'never written over theirs unseen');
      window.sessionStorage.clear();
    }
  });

  it('what is wrong is beside its field, once; a refused sponsor is named as refused', async () => {
    api.listUsableSponsors = async () => [{ ...sponsor, refused: { at: 'x', by: 'y', reason: 'z' } }];
    await open('ads/[id]/edit/page');
    assert.deepEqual(sent('listUsableSponsors'), [['listUsableSponsors', 'ads_1']]);
    assert.match(q('ad-form')!.textContent!, /Dalw Water Trust \(refused\)/);
    assert.deepEqual(all('ad-field-problem').map((e) => e.textContent), ['This sponsor was refused.']);
    api.updateAdCampaign = async () => ({ ok: false, status: 400, code: 'invalid_request', fields: { linkUrl: 'not_https' } });
    await save();
    assert.equal(q('ad-feedback')!.textContent, 'Some fields need attention.');
    assert.ok(all('ad-field-problem').some((e) => e.textContent === 'The address has to start with https://.'));
  });

  it('warns whoever could still approve it, and nobody else', async () => {
    await open('ads/[id]/edit/page');
    assert.ok(q('ad-edit-warning'));
    api.getAdCampaign = async () => campaign({ createdBy: 'bilal' });
    await open('ads/[id]/edit/page');
    assertNoElement(q('ad-edit-warning'));
  });

  it('crops to the card’s shape, in words about a picture, and refuses one that is too small', async () => {
    const size = { width: 1000, height: 1000 };
    const RealImage = globalThis.Image;
    Object.assign(globalThis, { Image: class { onload = () => {}; naturalWidth = size.width; naturalHeight = size.height; set src(_: string) { setTimeout(() => this.onload(), 0); } } });
    Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined });
    const choose = async () => {
      const input = q<HTMLInputElement>('ad-picture')!;
      const field = input.matches('input') ? input : (document.querySelector('input[type="file"]') as HTMLInputElement);
      Object.defineProperty(field, 'files', { value: [new File(['x'], 'well.png', { type: 'image/png' })], configurable: true });
      await React.act(async () => {
        field.dispatchEvent(new window.Event('change', { bubbles: true }));
        await new Promise((done) => setTimeout(done, 10));
      });
    };
    try {
      await open('ads/new/page');
      await choose();
      assert.equal(Number(q('video-thumbnail-crop-frame')!.dataset.aspect), 1.7778);
      const words = q('video-thumbnail-cropper')!.textContent!;
      assert.ok(words.includes('Choose the part to show') && !/video|thumbnail/i.test(words), words);
      assert.equal(Number(q<HTMLInputElement>('video-thumbnail-crop-zoom')!.max), 1000 / 640);
      await page!.click('video-thumbnail-crop-cancel');
      Object.assign(size, { width: 900, height: 340 });
      await choose();
      assertNoElement(q('video-thumbnail-cropper'));
      assert.match(q('ad-feedback')!.textContent!, /at least 640 by 360/);
    } finally {
      Object.assign(globalThis, { Image: RealImage });
    }
  });
});

describe('Show ads', () => {
  it('is never turned on unasked', async () => {
    await open('ads/page');
    await page!.click('ads-switch');
    await page!.click('ads-on-cancel');
    assert.deepEqual(calls.filter(([n]) => n === 'setFeature'), []);
    await page!.click('ads-switch');
    await page!.click('ads-on-confirm');
    assert.deepEqual(calls.filter(([n]) => n === 'setFeature'), [['setFeature', 'ads', true, 1]]);
  });
});
