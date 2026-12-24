/**
 * The audit log page and names instead of ids (issues #711, #745): who sees the page, action
 * labels in en and ar, people and items by name with the system actors as "System", id-valued
 * details named, the names request of a page, and the page's URLs.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AdminNames } from '@al-ummah/shared-types';
import { canReadAudit } from '../src/lib/roles';
import { actionKey, actionLabel, auditHref, splitTemplate, detailValue, detailViews, itemHref, itemView, namesRequestOf, paymentsLine, personView } from '../src/components/audit/audit-model';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { textWithoutPopovers } from './support/visible-text';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { PersonName } from '../src/components/audit/Named';
import { AuditEntryList, AuditVia, AuditWhat } from '../src/components/audit/AuditEntryList';

const ARABIC = /[؀-ۿ]/;
const t = createTranslator('en');
const tAr = createTranslator('ar');

const names: AdminNames = {
  users: { usr_1: { id: 'usr_1', found: true, name: 'Aisha Rahman', userName: 'aisha', email: 'aisha@example.com' }, usr_2: { id: 'usr_2', found: true, name: null, userName: 'omar', email: null } },
  items: { 'channel:ch_1': { kind: 'channel', id: 'ch_1', found: true, title: 'Daily reminders' }, 'video:vid_1': { kind: 'video', id: 'vid_1', found: false, title: null } },
};

describe('audit log', () => {
  it('is for admins and super admins only', () => {
    assert.equal(canReadAudit('admin'), true);
    assert.equal(canReadAudit('super_admin'), true);
    assert.equal(canReadAudit('moderator'), false);
    assert.equal(canReadAudit(undefined), false);
  });

  it('names every action in words, in English and Arabic', () => {
    assert.equal(actionLabel('transfer', t), 'Ownership transferred');
    assert.equal(actionLabel('purge-request', t), 'Permanent deletion requested');
    assert.equal(actionLabel('auth_request.info_sent', t), 'More information requested');
    // Status page actions read by their verb
    assert.equal(actionLabel('status.incident.edit', t), 'Edited');
    assert.equal(actionLabel('site-domain-add', tAr), 'أُضيف نطاق');
    // Channel moves and handles (wiki AUN-CHANNEL-CLAIM)
    assert.equal(actionLabel('move-offer-stop', t), 'Channel offer stopped');
    assert.equal(actionLabel('move-offer-stop', tAr), 'أُوقف عرض القناة');
    assert.equal(actionLabel('transfer-refused', t), 'Ownership transfer refused');
    assert.equal(actionLabel('handle-take', tAr), 'استُعيد معرّف رسمي');
    assert.equal(actionLabel('handle-release', t), 'Handle released');
    assert.equal(actionLabel('handle-taken-away', t), 'Official handle taken for another channel');
    // Screen capture in the native Admin apps
    assert.equal(actionLabel('review_capture.screenshot', t), 'Screenshot taken in the review queue');
    assert.equal(actionLabel('review_capture.recording_started', tAr), 'بدأ تسجيل الشاشة في قائمة المراجعة');
    // Labels are found by the key form of their action, so a label under any other key never shows
    for (const key of Object.keys(en.auditLog.actions)) assert.equal(actionKey(key), key, key);
    // An action with no words yet still reads as words
    assert.equal(actionLabel('brand_new.thing-done', t), 'brand new thing done');
    assert.equal(actionKey('Site-Grant'), 'site_grant');
  });

  it('has Arabic for every audit string, using مرئي for video', () => {
    const walk = (a: Record<string, unknown>, b: Record<string, unknown>, path: string) => {
      for (const [k, v] of Object.entries(a)) {
        if (typeof v === 'string') {
          assert.equal(typeof b[k], 'string', `${path}.${k}`);
          assert.ok(ARABIC.test(b[k] as string) || /^\{\w+\}$/.test(v), `${path}.${k} is not Arabic`);
          assert.ok(!/فيديو/.test(b[k] as string), `${path}.${k} says فيديو`);
        } else walk(v as Record<string, unknown>, b[k] as Record<string, unknown>, `${path}.${k}`);
      }
    };
    walk(en.auditLog as never, ar.auditLog as never, 'auditLog');
    assert.equal(ar.auditLog.kinds.video, 'مرئي');
    assert.equal(ar.nav.audit, 'سجل التدقيق');
  });

  it('shows people by name with the email beside it, and system actors as System', () => {
    assert.deepEqual(personView('usr_1', names, t), { id: 'usr_1', label: 'Aisha Rahman', email: 'aisha@example.com', href: '/users/usr_1', system: false, found: true, unknown: false });
    // No @handle (handles belong to channels): a user without a name or an email is unknown
    assert.equal(personView('usr_2', names, t).label, 'Unknown user');
    assert.equal(personView('usr_2', names, t).unknown, true);
    // Display name, then the email (the lookup's, else the one the row stored), then "Unknown user": never the id
    assert.equal(personView('usr_9', names, t, 'x@example.com').label, 'x@example.com');
    assert.equal(personView('usr_9', names, t, 'x@example.com').unknown, false);
    assert.equal(personView('usr_9', names, t, '  ').label, 'Unknown user');
    assert.equal(personView('usr_9', null, t).label, 'Unknown user');
    assert.equal(personView('usr_9', null, tAr).label, 'مستخدم غير معروف');
    assert.equal(personView('usr_9', null, t).href, '/users/usr_9');
    assert.equal(itemView('user', 'usr_9', null, t).unknown, true);
    assert.deepEqual(personView('system:trash-cleanup', names, tAr), { id: 'system:trash-cleanup', label: 'النظام', email: null, href: null, system: true, found: true, unknown: false });
  });

  it('shows items by title, and their id when they have none', () => {
    assert.deepEqual(itemView('channel', 'ch_1', names, t), { kind: 'channel', id: 'ch_1', label: 'Daily reminders', href: '/channels/ch_1', found: true });
    assert.equal(itemView('channel', 'ch_1', names, t).unknown, undefined);
    assert.equal(itemView('video', 'vid_1', names, t).label, 'vid_1');
    assert.equal(itemHref('post', 'p1'), null);
  });

  it('names id-valued details and leaves the rest as text', () => {
    const views = detailViews({ channelId: 'ch_1', newOwnerId: 'usr_1', reason: 'spam', count: 3, empty: '' }, names, t);
    assert.deepEqual(views.map((v) => (v.type === 'ref' ? `${v.key}=${v.item.label}` : `${v.key}:${v.value}`)), ['channelId=Daily reminders', 'newOwnerId=Aisha Rahman', 'reason:Spam', 'count:3']);
  });

  it('says a report’s reason and status and known enum detail values in words, and any other text as it was written (#1491)', () => {
    assert.deepEqual(['misinformation', 'Asked by the owner', 'constructor'].map((v) => detailValue('reason', v, t)), ['Misinformation', 'Asked by the owner', 'constructor']);
    assert.deepEqual(['reviewing', 'suspended'].map((v) => detailValue('status', v, t)), ['Reviewing', 'suspended']);
    assert.equal(detailValue('note', 'spam', t), 'spam');
    assert.deepEqual([detailValue('reason', 'misinformation', tAr), detailValue('status', 'reviewing', tAr), detailValue('reason', 'كتبه المالك', tAr)], [ar.reason.misinformation, ar.status.reviewing, 'كتبه المالك']);

    // Per-key enum values in en and ar (#1491)
    assert.equal(detailValue('action', 'revoke_sessions', t), 'Sign out everywhere');
    assert.equal(detailValue('action', 'revoke_sessions', tAr), 'تسجيل الخروج من كل الأجهزة');
    assert.equal(detailValue('value', 'keep_unread', t), 'Keep unread');
    assert.equal(detailValue('value', 'keep_unread', tAr), 'الإبقاء غير مقروء');
    assert.equal(detailValue('value', 'mark_read', t), 'Mark read');
    assert.equal(detailValue('value', 'mark_read', tAr), 'تحديد كمقروء');
    assert.equal(detailValue('mode', 'dry_run', t), 'Dry run');
    assert.equal(detailValue('mode', 'dry_run', tAr), 'تشغيل تجريبي');
    assert.equal(detailValue('soft', true, t), 'Yes');
    assert.equal(detailValue('soft', false, tAr), 'لا');
  });

  it('asks for every person and item a page mentions, once, and never for the system', () => {
    const req = namesRequestOf([
      { actorId: 'usr_1', target: { kind: 'video', id: 'vid_1' }, details: { channelId: 'ch_1', ownerId: 'usr_2' } },
      { actorId: 'usr_1', target: { kind: 'user', id: 'usr_3' }, details: null },
      { actorId: 'system:cleanup', details: null },
    ]);
    assert.deepEqual(req.users.sort(), ['usr_1', 'usr_2', 'usr_3']);
    assert.deepEqual(req.items.map((i) => `${i.kind}:${i.id}`).sort(), ['channel:ch_1', 'video:vid_1']);
  });

  it('keeps the filters in the URL and drops empty ones', () => {
    assert.equal(auditHref({}), '/audit');
    assert.equal(auditHref({ actorId: 'usr_1', area: '', action: 'hide', cursor: '2026|content:1' }), '/audit?actorId=usr_1&action=hide&cursor=2026%7Ccontent%3A1');
  });

  it('puts a name into a translated template without losing the rest', () => {
    assert.deepEqual(splitTemplate('by {actor}', ['actor']), ['by ', { slot: 'actor' }]);
    assert.deepEqual(splitTemplate(tAr('creators.historyBy', { date: '١ نوفمبر' }), ['actor']).filter((p) => typeof p !== 'string'), [{ slot: 'actor' }]);
    assert.deepEqual(splitTemplate('{a} and {b}', ['a']), [{ slot: 'a' }, ' and ', '{b}']);
  });
});

describe('an unknown user in a history line', () => {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const render = (element: React.ReactElement, locale: 'en' | 'ar' = 'en') =>
    renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'light' }, element) as never);
  (globalThis as unknown as { React: unknown }).React = React;

  it('renders invite-created account roles as localized labels', () => {
    const entry = { id: 'audit_1', action: 'invite-created', actorId: 'usr_1', details: { authRoles: ['Scholar'] }, createdAt: '' };
    for (const [locale, tr, label] of [['en', t, 'Scholar'], ['ar', tAr, 'عالِم']] as const) {
      const doc = JSDOM.fragment(render(React.createElement(AuditWhat, { entry, names: null, t: tr, locale, showTarget: false }), locale));
      const details = doc.querySelector('[data-testid="audit-details"]')!;
      assert.equal(details.querySelector('dd')?.textContent, label);
      if (locale === 'ar') assert.doesNotMatch(details.textContent ?? '', /Scholar|authRoles/);
    }
    assert.equal(detailValue('roles', ['member', 'Super Admin'], tAr), 'عضو، مشرف عام');
    assert.equal(detailValue('authRoles', [], tAr), tAr('content.none'));
    assert.doesNotMatch(detailValue('roles', ['legacy_role'], tAr), /legacy_role/);
  });

  it('shows the localized tier target on an edit in the global audit feed', () => {
    const entry = { id: 'audit_2', action: 'edit', actorId: 'usr_1', target: { kind: 'creator-tier', id: 'member' }, details: {}, createdAt: '' };
    for (const nameAr of ['مجاني', 'الفئة المجانية']) {
      const tiers = { member: { name: 'Free', nameAr } };
      const doc = JSDOM.fragment(render(React.createElement(AuditWhat, { entry, names: null, t: tAr, locale: 'ar', showTarget: true, tiers }), 'ar'));
      assert.equal(textWithoutPopovers(doc.querySelector('[data-testid="audit-target"]')!), nameAr);
    }
  });

  it('names current and previous tiers in user history while preserving the stored record', () => {
    const entry = { id: 'audit_1', action: 'creator-tier', actorId: 'usr_1', details: { tierId: 'custom', source: 'admin' }, previous: { tierId: 'member' }, createdAt: '' };
    const tiers = { custom: { name: 'Custom tier', nameAr: 'فئة خاصة' } };
    const html = render(React.createElement(AuditWhat, { entry, names: null, t: tAr, locale: 'ar', showTarget: false, tiers }), 'ar');
    const text = html.replace(/<pre.*?<\/pre>/s, '').replace(/<[^>]+>/g, ' ');
    assert.match(text, /فئة خاصة/);
    assert.match(text, /مجاني/);
    assert.doesNotMatch(text, /\b(?:member|admin|custom)\b/i);
    assert.match(html, /<pre[^>]*>[\s\S]*member/);
  });

  it('says what a report was before, in both languages', () => {
    const entry = { id: 'content:1', action: 'report-review-stop', actorId: 'usr_1', details: { reportId: 'rep_1', reason: 'misinformation' }, previous: { status: 'reviewing', value: 'x' }, createdAt: '' };
    for (const [locale, tr, m] of [['en', t, en], ['ar', tAr, ar]] as const) {
      const text = render(React.createElement(AuditWhat, { entry, names: null, t: tr, showTarget: false }), locale).replace(/<pre.*?<\/pre>/s, '').replace(/<[^>]+>/g, ' ');
      const said = tr('auditLog.previous', { value: [`${m.auditLog.detailKeys.status}: ${m.status.reviewing}`, 'x'].join(tr('common.sep')) });
      assert.ok(text.includes(said), `${said} in ${text}`);
      assert.ok(text.includes(m.auditLog.detailKeys.reportId) && text.includes(m.reason.misinformation) && !text.includes('misinformation'));
    }

    // Settings rows translate both details.value and previous.value (#1491)
    const settingEntry = { id: 'settings:1', action: 'setting-change', actorId: 'usr_1', setting: 'notifications:menu-open', details: { value: 'keep_unread' }, previous: { value: 'mark_read' }, createdAt: '' };
    for (const [locale, tr, m] of [['en', t, en], ['ar', tAr, ar]] as const) {
      const visible = render(React.createElement(AuditWhat, { entry: settingEntry, names: null, t: tr, showTarget: false }), locale).replace(/<details[\s\S]*?<\/details>/, '').replace(/<[^>]+>/g, ' ');
      assert.ok(visible.includes(m.auditLog.values.value.keep_unread), `${locale}: expected keep_unread label in ${visible}`);
      assert.ok(visible.includes(m.auditLog.values.value.mark_read), `${locale}: expected mark_read label in ${visible}`);
      assert.ok(!visible.includes('keep_unread') && !visible.includes('mark_read'), `${locale}: raw enum leaked into ${visible}`);
    }
  });

  // Without the /users link: next/link does not render in this plain-Node test (the label and detail are the same)
  const plain = (p: ReturnType<typeof personView>) => ({ ...p, href: null });
  // Two @types/react meet here: the component as a plain function component
  const Person = PersonName as unknown as React.FC<{ person: ReturnType<typeof personView> }>;

  it('reads "Unknown user" with the id only in a copyable detail', () => {
    const html = render(React.createElement(Person, { person: plain(personView('usr_unknown_1', null, t)) }));
    assert.match(html, />Unknown user</);
    // The id is in the disclosure (and the link's title), never as the line's text
    assert.match(html, /data-testid="unknown-user-id"/);
    assert.match(html, /data-testid="unknown-user-id-value"[^>]*>usr_unknown_1</);
    assert.match(html, /aria-label="Copy the user id"/);
    const visibleLine = html.replace(/<span[^>]*\shidden=""[\s\S]*$/, '').replace(/\s(title|data-[a-z-]+)="[^"]*"/g, '');
    assert.doesNotMatch(visibleLine, /usr_/);
  });

  it('reads in Arabic and shows no copy detail for a named user', () => {
    const ar = render(React.createElement(Person, { person: plain(personView('usr_unknown_1', null, tAr)) }), 'ar');
    assert.match(ar, /مستخدم غير معروف/);
    assert.match(ar, /aria-label="نسخ معرّف المستخدم"/);
    const named = render(React.createElement(Person, { person: plain(personView('usr_1', names, t)) }));
    assert.doesNotMatch(named, /unknown-user-id/);
    assert.match(named, /Aisha Rahman/);
  });
});

describe('Payments rows in words (never raw codes)', () => {
  const en_ = createTranslator('en');
  const ar_ = createTranslator('ar');
  const tiers = { creator: { name: 'Creator', nameAr: 'صانع محتوى' } };
  it('names the provider, key, price and the user given free months', () => {
    assert.equal(paymentsLine({ action: 'update', target: { kind: 'billing-provider', id: 'paygood' }, details: { enabled: true } }, en_, 'en')!.template, 'Payment provider turned on: PayGood');
    assert.equal(paymentsLine({ action: 'update', target: { kind: 'billing-provider', id: 'fake' }, details: { mode: 'live' } }, en_, 'en')!.template, 'Payment provider switched to Live: Test provider');
    assert.equal(paymentsLine({ action: 'credential-set', target: { kind: 'billing-provider', id: 'paygood' }, details: { field: 'apiKey', mode: 'test' } }, en_, 'en')!.template, 'API key saved for PayGood (Test)');
    assert.equal(paymentsLine({ action: 'save', target: { kind: 'billing-price', id: 'creator:month:USD' }, details: { tierId: 'creator', period: 'month', currency: 'USD', amount: 500 } }, en_, 'en', tiers)!.template, 'Price saved: Creator, Monthly, $5.00');
    const comp = paymentsLine({ action: 'billing-comp', target: { kind: 'user', id: 'usr_1' }, details: { tierId: 'creator' } }, en_, 'en', tiers)!;
    assert.deepEqual([comp.template, comp.user], ['Complimentary Creator given to {user}', 'usr_1']);
    assert.equal(paymentsLine({ action: 'update', target: { kind: 'billing-settings', id: 'tax' }, details: { undo: true } }, en_, 'en')!.undone, true);
    assert.equal(paymentsLine({ action: 'hide', target: { kind: 'video', id: 'v' }, details: {} }, en_, 'en'), null, 'other rows keep their own words');
  });
  it('Arabic: Arabic words and the tier\'s Arabic name', () => {
    const line = paymentsLine({ action: 'billing-comp', target: { kind: 'user', id: 'usr_1' }, details: { tierId: 'creator' } }, ar_, 'ar', tiers)!;
    assert.match(line.template, /صانع محتوى/);
    assert.doesNotMatch(line.template, /billing|creator/);
  });
});

describe('how an agent made a change (#2411)', () => {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const render = (element: React.ReactElement, locale: 'en' | 'ar' = 'en') =>
    renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'light' }, element) as never);
  (globalThis as unknown as { React: unknown }).React = React;
  const Via = AuditVia as unknown as React.FC<{ via: unknown; locale: 'en' | 'ar' }>;

  it('says "via Claude in Studio" or "via <app>" in en and ar, isolated; nothing for a person or an older row', () => {
    const studio = { clientId: 'aun-studio-desktop', agentName: 'Claude', agentReported: true };
    const en_ = render(React.createElement(Via, { via: studio, locale: 'en' }));
    assert.match(en_, /data-testid="audit-via"/);
    assert.match(en_, /data-agent-reported="true"/);
    assert.ok(en_.includes('<bdi>via Claude in Studio</bdi>'), en_);
    assert.ok(render(React.createElement(Via, { via: studio, locale: 'ar' }), 'ar').includes('<bdi>عبر Claude في الاستوديو</bdi>'));
    assert.ok(render(React.createElement(Via, { via: { clientId: 'c1', clientName: 'Cursor' }, locale: 'en' })).includes('<bdi>via Cursor</bdi>'));
    assert.ok(render(React.createElement(Via, { via: { clientId: 'c1', clientName: 'Cursor' }, locale: 'ar' }), 'ar').includes('<bdi>عبر Cursor</bdi>'));
    for (const via of [undefined, null, {}]) assert.equal(render(React.createElement(Via, { via, locale: 'en' })), '');
  });

  it('the item pages\' history lists it beside who made the change', () => {
    const List = AuditEntryList as unknown as React.FC<Record<string, unknown>>;
    const entries = [
      { id: 'content:1', action: 'delete', actorId: 'usr_agent', details: null, createdAt: '2026-12-01T00:00:00.000Z', via: { clientId: 'c1', clientName: 'Claude' } },
      { id: 'content:2', action: 'delete', actorId: 'usr_person', details: null, createdAt: '2026-12-01T00:00:00.000Z' },
    ];
    for (const [locale, tr, said] of [['en', t, 'via Claude'], ['ar', tAr, 'عبر Claude']] as const) {
      const html = render(React.createElement(List, { entries, names: null, t: tr, locale }), locale);
      assert.equal((html.match(/data-testid="audit-via"/g) ?? []).length, 1, 'only the agent\'s row');
      assert.ok(html.includes(`<bdi>${said}</bdi>`), `${said} in ${locale}`);
    }
  });
});
