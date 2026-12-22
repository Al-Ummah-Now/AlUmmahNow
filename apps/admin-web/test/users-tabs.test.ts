/**
 * Users area PageTabs: Users (/users) and Invites (/users/invites) share the PageTabs strip,
 * mark the active route (including /users/invites/new), render in English and Arabic, and omit
 * the strip completely when only one tab is permitted.
 */
import Module from 'node:module';
import * as React from 'react';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NavAccess } from '../src/components/shell/nav-model';

(globalThis as { React?: unknown }).React = React;

let currentPath = '/users';
const req = Module.createRequire(__filename);

function stub(name: string, exports: unknown) {
  const id = req.resolve(name);
  const mod = new Module(id);
  mod.filename = id;
  mod.loaded = true;
  mod.exports = exports;
  req.cache[id] = mod;
}

stub('next/navigation', {
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }),
  usePathname: () => currentPath,
  useSearchParams: () => new URLSearchParams(),
});

stub('next/link', {
  useLinkStatus: () => ({ pending: false }),
  __esModule: true,
  default: ({ href, children, prefetch: _p, ...rest }: { href: string; children?: React.ReactNode; prefetch?: boolean } & Record<string, unknown>) =>
    React.createElement('a', { href, ...rest }, children),
});

const admin: NavAccess = {
  contact: true,
  processing: true,
  errors: true,
  manageUsers: true,
  invites: true,
  staleUploads: true,
  media: true,
  mediaRead: true,
  ops: true,
};

async function renderTabs(pathname: string, locale: 'en' | 'ar', access: NavAccess) {
  const { NavAccessContext } = await import('../src/components/shell/nav-access');
  const { I18nProvider } = await import('../src/i18n/I18nProvider');
  const { PageTabs } = await import('../src/components/PageTabs');
  currentPath = pathname;
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { locale, children: null } as never,
      React.createElement(
        NavAccessContext.Provider,
        { value: access },
        React.createElement(PageTabs, { area: '/users', label: 'subPages.users.label' }),
      ),
    ),
  );
}

describe('Users PageTabs', () => {
  it('renders Users and Invites tabs and marks Users active on /users', async () => {
    const html = await renderTabs('/users', 'en', admin);
    assert.match(html, /data-testid="users-tabs"/);
    assert.match(html, /aria-label="Users sections"/);
    assert.match(html, /href="\/users"[^>]*aria-current="page"[^>]*data-testid="users-tab-users"/);
    assert.match(html, /href="\/users\/invites"[^>]*data-testid="users-tab-invites"/);
    assert.doesNotMatch(html, /href="\/users\/invites"[^>]*aria-current="page"/);
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
  });

  it('marks Invites active on /users/invites and /users/invites/new in Arabic too', async () => {
    for (const path of ['/users/invites', '/users/invites/new']) {
      const html = await renderTabs(path, 'ar', admin);
      assert.match(html, /aria-label="أقسام المستخدمين"/);
      assert.match(html, />المستخدمون</);
      assert.match(html, />الدعوات</);
      assert.match(html, /href="\/users\/invites"[^>]*aria-current="page"[^>]*data-testid="users-tab-invites"/);
      assert.doesNotMatch(html, /href="\/users"[^>]*aria-current="page"/);
    }
  });

  it('shows no tab strip when the admin cannot see invites (no one-tab strip)', async () => {
    const html = await renderTabs('/users', 'en', { ...admin, invites: false });
    assert.equal(html, '');
  });
});
