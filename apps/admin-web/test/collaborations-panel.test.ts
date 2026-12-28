/**
 * The collaborations on the admin video and channel pages (AUN-958): who, in which state, since when;
 * a name is removed with a reason, an open invitation cancelled without one, a closed one only shown.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { COLLABORATION_STATES, type AdminCollaboration, type AdminCollaborationPage, type CollaborationState } from '@al-ummah/shared-types';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { CollaborationsPanel } from '../src/components/content/CollaborationsPanel';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';
import { actionLabel } from '../src/components/audit/audit-model';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

const row = (id: string, state: CollaborationState, over: Partial<AdminCollaboration> = {}): AdminCollaboration => ({
  id,
  state,
  item: { kind: 'video', id: 'vid_1', title: 'An evening with the Seerah', titleLocalized: { ar: 'أمسية مع السيرة' } },
  ownerChannel: { id: 'ch_owner', name: 'Owner channel' },
  channel: { id: `ch_${id}`, name: `Channel ${id}`, nameLocalized: { ar: 'قناة نور' } },
  analytics: false,
  since: '2026-12-26T12:00:00.000Z',
  by: { id: 'usr_1', name: 'Omar Idris' },
  ...over,
});

function render(page: AdminCollaborationPage | null, over: { of?: 'videos' | 'channels'; id?: string; canManage?: boolean; locale?: 'en' | 'ar' } = {}) {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const refuse = async () => ({ ok: false as const, status: 500, error: 'not called' });
  const panel = React.createElement(CollaborationsPanel, { of: over.of ?? 'videos', id: over.id ?? 'vid_1', page, canManage: over.canManage ?? true, more: refuse, end: refuse });
  return JSDOM.fragment(renderToStaticMarkup(React.createElement(Provider, { locale: over.locale ?? 'en', theme: 'light' }, panel) as never));
}
const rowsOf = (dom: DocumentFragment) => [...dom.querySelectorAll('[data-testid="collaboration-row"]')];
const plain = (el: Element | DocumentFragment) => (el.textContent ?? '').replace(/[\u2066-\u2069]/g, '');

describe('the collaborations of a video in the admin', () => {
  it('offers Remove for an accepted channel, Cancel for a waiting one, and nothing for a closed one', () => {
    const rows = rowsOf(render({ items: COLLABORATION_STATES.map((s) => row(s, s)), cursor: null }));
    assert.equal(rows.length, COLLABORATION_STATES.length);
    for (const el of rows) {
      const state = el.getAttribute('data-state');
      assert.equal(!!el.querySelector('[data-testid="collaboration-remove"]'), state === 'accepted', `${state}`);
      assert.equal(!!el.querySelector('[data-testid="collaboration-cancel"]'), state === 'waiting', `${state}`);
      assert.equal(!!el.querySelector('textarea'), state === 'accepted', `${state}: only a removal asks for a reason`);
    }
  });

  it('shows the channel, the person and the analytics right, each linked to its page', () => {
    const [el] = rowsOf(render({ items: [row('noor', 'accepted', { analytics: true })], cursor: null }));
    assert.ok(el.querySelector('a[href="/channels/ch_noor"]') && el.querySelector('a[href="/users/usr_1"]'));
    for (const text of ['Channel noor', 'By Omar Idris', en.collaborations.analytics, en.collaborations.states.accepted]) assert.ok(plain(el).includes(text), text);
    const [own] = rowsOf(render({ items: [row('x', 'expired', { by: undefined })], cursor: null }));
    assert.ok(!own.querySelector('a[href^="/users/"]'), 'nobody did it: no name');
  });

  it('asks for a reason both channels read, within its length', () => {
    const dom = render({ items: [row('noor', 'accepted')], cursor: null });
    const field = dom.querySelector('textarea');
    assert.deepEqual([field?.getAttribute('minlength'), field?.getAttribute('maxlength')], ['10', '500']);
    for (const text of ['Remove Channel noor from this video?', en.collaborations.removeTold, 'Both channels read this. 10 to 500 characters.']) assert.ok(plain(dom).includes(text), text);
  });

  it('a role that only reads gets no buttons', () => {
    assert.equal(render({ items: [row('a', 'accepted'), row('b', 'waiting')], cursor: null }, { canManage: false }).querySelectorAll('button[data-testid^="collaboration-"]').length, 0);
  });

  it('says when there are none, when they could not be read, and when there are more', () => {
    assert.ok(plain(render({ items: [], cursor: null })).includes(en.collaborations.none));
    assert.ok(plain(render(null)).includes(en.collaborations.loadFailed));
    assert.ok(!render({ items: [row('a', 'accepted')], cursor: null }).querySelector('[data-testid="collaborations-more"]'));
    assert.ok(render({ items: [row('a', 'accepted')], cursor: 'next' }).querySelector('[data-testid="collaborations-more"]'));
  });

  it('a channel or video that is gone says so, with its id as the tooltip', () => {
    const gone = { items: [row('gone', 'removed', { channel: { id: 'ch_gone', name: '' }, item: { kind: 'video', id: 'vid_gone', title: '' } })], cursor: null };
    const channel = render(gone).querySelector('a[href="/channels/ch_gone"]');
    assert.deepEqual([channel?.textContent, channel?.getAttribute('title')], [en.collaborations.goneChannel, 'ch_gone']);
    const video = render(gone, { of: 'channels', id: 'ch_owner', locale: 'ar' }).querySelector('a[href="/videos/vid_gone"]');
    assert.deepEqual([video?.textContent, video?.getAttribute('title')], [ar.collaborations.goneVideo, 'vid_gone']);
  });
});

describe('the collaborations of a channel in the admin', () => {
  const page = { items: [row('noor', 'accepted'), row('other', 'waiting', { item: { kind: 'stream', id: 'live_1', title: 'A recording' } })], cursor: null };
  it('names the video, and whether the channel was invited or did the inviting', () => {
    const [mine, theirs] = [rowsOf(render(page, { of: 'channels', id: 'ch_owner' })), rowsOf(render(page, { of: 'channels', id: 'ch_noor' }))];
    assert.ok(plain(mine[0]).includes('Invited Channel noor') && plain(theirs[0]).includes('On Owner channel'));
    assert.ok(mine[0].querySelector('a[href="/videos/vid_1"]'));
    assert.ok(!mine[1].querySelector('a[href^="/videos/"]'), 'a recording has no admin video page');
  });

  it('reads in Arabic: names, titles and numbers', () => {
    const dom = render({ items: [row('noor', 'accepted')], cursor: null }, { of: 'channels', id: 'ch_owner', locale: 'ar' });
    for (const text of [ar.collaborations.channelTitle, 'أمسية مع السيرة', 'دعت قناة نور', 'من ١٠ إلى ٥٠٠ حرف']) assert.ok(plain(dom).includes(text), text);
    assert.ok(!/[0-9]/.test(plain(dom)));
  });
});

describe('using the card', () => {
  it('removes with the reason, cancels without one, and reads the next page once', async () => {
    const dom = openDom();
    const calls: unknown[] = [];
    const items = { a: row('a', 'accepted'), b: row('b', 'waiting', { item: { kind: 'stream', id: 'live_1', title: 'A recording' } }) };
    const element = React.createElement(CollaborationsPanel, {
      of: 'channels',
      id: 'ch_owner',
      page: { items: [items.a], cursor: 'c1' },
      canManage: true,
      more: async (...args) => (calls.push(['more', ...args]), { ok: true, data: { items: [items.a, items.b], cursor: null } }),
      end: async (item, id, reason) => (calls.push(['end', item.kind, item.id, id, reason]), { ok: true, data: { ...items[id as 'a' | 'b'], state: reason ? 'removed' : 'cancelled', since: '2026-12-28T00:00:00.000Z' } }),
    });
    const m = await mount(element);
    const states = () => [...document.querySelectorAll('[data-testid="collaboration-row"]')].map((el) => el.getAttribute('data-state'));

    await m.click('collaborations-more');
    assert.deepEqual(states(), ['accepted', 'waiting'], 'a row on both pages shows once');
    assertNoElement(m.q('collaborations-more'));

    await m.click('collaboration-remove');
    assert.equal((m.q('collaboration-remove-confirm') as HTMLButtonElement).disabled, true, 'no reason yet');
    await m.type('collaboration-remove-reason', 'The channel asked for this');
    await m.submit(document.querySelector('[data-testid="collaboration-remove-dialog"] form'));
    assert.ok(plain(document.body).includes(en.collaborations.removed));

    await m.click('collaboration-cancel');
    await m.submit(document.querySelector('[data-testid="collaboration-cancel-dialog"] form'));
    assert.ok(plain(document.body).includes(en.collaborations.cancelled));

    assert.deepEqual(states(), ['removed', 'cancelled'], 'also the row of a later page, which the refresh does not read');
    assert.deepEqual(calls, [
      ['more', 'channels', 'ch_owner', 'c1'],
      ['end', 'video', 'vid_1', 'a', 'The channel asked for this'],
      ['end', 'stream', 'live_1', 'b', undefined],
    ]);
    await m.unmount();
    dom.window.close();
  });
});

it('the audit log has words for both changes', () => {
  for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
    const t = createTranslator(locale);
    assert.equal(actionLabel('collaboration-remove', t), m.auditLog.actions.collaboration_remove);
    assert.equal(actionLabel('collaboration-cancel', t), m.auditLog.actions.collaboration_cancel);
  }
});
