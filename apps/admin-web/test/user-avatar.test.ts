/**
 * User avatars in the Users list (`UsersTable`) and on a user's detail header (`users/[id]/page.tsx`):
 * shows first + last initial for multi-word non-Arabic names, first letter (initial form) for
 * Arabic names, `?` when neither name nor email is present, and an accessible `role="img"` label.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import type { AdminUserRow } from '@al-ummah/shared-types';
import type { UserDetailView } from '../src/lib/api/content-types';
import { avatarInitials } from '../src/components/search/autocomplete-model';
import { UsersTable } from '../src/components/users/UsersTable';
import { UserDetailHeader } from '../src/app/(protected)/users/[id]/UserDetailHeader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { createTranslator } from '../src/i18n/translate';

(globalThis as unknown as { React: unknown }).React = React;

const tEn = createTranslator('en');
const tAr = createTranslator('ar');
const noop = async () => ({ ok: true as const, data: { changed: [], unchanged: [], skippedSuperAdmin: [] } });
const noopTier = async () => ({ ok: true as const, data: {} as never });

function renderIn(locale: 'en' | 'ar', node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, { locale, theme: 'dark' } as never, node) as never,
  );
}

function userRow(over: Partial<AdminUserRow> = {}): AdminUserRow {
  return {
    id: 'usr_1',
    displayName: 'Tariq Mansoor',
    userName: null,
    email: 'tariq.mansoor@example.com',
    avatarUrl: null,
    createdAt: '2026-11-10T00:00:00Z',
    isBanned: false,
    ...over,
  };
}

function userDetail(over: Partial<UserDetailView> = {}): UserDetailView {
  return {
    id: 'usr_1',
    displayName: 'Tariq Mansoor',
    userName: null,
    email: 'tariq.mansoor@example.com',
    emailSource: 'auth',
    profileEmail: null,
    bio: '',
    avatarUrl: null,
    timezone: 'UTC',
    createdAt: '2026-11-10T00:00:00Z',
    updatedAt: null,
    isBanned: false,
    ban: null,
    profileDeleted: false,
    counts: { videos: 0, playlists: 0, watchHistory: 0, subscriptions: 0, comments: 0 },
    channels: [],
    reports: [],
    audit: [],
    jobs: null,
    ...over,
  };
}

describe('user avatar initials', () => {
  it('takes first + last initials for multi-word Latin names and first letter for Arabic or single names', () => {
    assert.equal(avatarInitials('Tariq Mansoor'), 'TM');
    assert.equal(avatarInitials('Yusuf Ibn Khalid'), 'YK');
    assert.equal(avatarInitials('  ✨ Sara  —  Haddad '), 'SH');
    assert.equal(avatarInitials('\u0301émile Zola'), 'ÉZ');
    assert.equal(avatarInitials('Madonna'), 'M');
    assert.equal(avatarInitials('amina.farooq@example.com'), 'A');
    assert.equal(avatarInitials('عمر زايد'), 'ع\u200D');
    assert.equal(avatarInitials('هناء القاسم'), 'ه\u200D');
    assert.equal(avatarInitials('🙂'), '?');
    assert.equal(avatarInitials(''), '?');
  });

  it('UsersTable renders accessible initials instead of an empty circle when avatarUrl is null', () => {
    const html = renderIn(
      'en',
      React.createElement(UsersTable, {
        items: [
          userRow({ id: 'usr_en', displayName: 'Tariq Mansoor', avatarUrl: null }),
          userRow({ id: 'usr_ar', displayName: 'عمر زايد', avatarUrl: null }),
          userRow({ id: 'usr_anon', displayName: '', email: null, avatarUrl: null }),
          userRow({ id: 'usr_img', displayName: 'Has Photo', avatarUrl: 'https://img.example/a.png' }),
        ],
        tiers: null,
        canManage: false,
        setTier: noopTier,
        bulkSetTier: noop,
      }),
    );

    assert.match(html, /role="img"[^>]*aria-label="Avatar of Tariq Mansoor"[^>]*>TM<\/span>/);
    assert.match(html, /role="img"[^>]*aria-label="Avatar of عمر زايد"[^>]*style="font-family:var\(--fanous-font-arabic\)[^"]*"[^>]*>ع\u200D<\/span>/);
    assert.match(html, /role="img"[^>]*aria-label="Avatar of Unknown user"[^>]*>\?<\/span>/);
    assert.match(html, /<img[^>]*src="https:\/\/img\.example\/a\.png"/);
    assert.equal((html.match(/data-testid="user-avatar-fallback"/g) ?? []).length, 3);
  });

  it('UsersTable formats the accessible avatar label in Arabic when rendered in ar', () => {
    const html = renderIn(
      'ar',
      React.createElement(UsersTable, {
        items: [userRow({ id: 'usr_ar', displayName: 'عمر زايد', avatarUrl: null })],
        tiers: null,
        canManage: false,
        setTier: noopTier,
        bulkSetTier: noop,
      }),
    );
    assert.match(html, /aria-label="الصورة الرمزية لـ عمر زايد"[^>]*>ع\u200D<\/span>/);
  });

  it('users/[id] UserDetailHeader renders accessible initials when avatarUrl is null (en & ar) and photo when set', () => {
    const enHtml = renderToStaticMarkup(React.createElement(UserDetailHeader, { user: userDetail(), t: tEn }) as never);
    assert.match(enHtml, /role="img"[^>]*aria-label="Avatar of Tariq Mansoor"[^>]*>TM<\/span>/);
    assert.match(enHtml, /h-16 w-16/);

    const arHtml = renderToStaticMarkup(
      React.createElement(UserDetailHeader, { user: userDetail({ displayName: 'عمر زايد' }), t: tAr }) as never,
    );
    assert.match(arHtml, /role="img"[^>]*aria-label="الصورة الرمزية لـ عمر زايد"[^>]*>ع\u200D<\/span>/);

    const imgHtml = renderToStaticMarkup(
      React.createElement(UserDetailHeader, { user: userDetail({ avatarUrl: 'https://img.example/u.png' }), t: tEn }) as never,
    );
    assert.match(imgHtml, /<img[^>]*src="https:\/\/img\.example\/u\.png"/);
    assert.doesNotMatch(imgHtml, /data-testid="user-avatar-fallback"/);
  });
});
