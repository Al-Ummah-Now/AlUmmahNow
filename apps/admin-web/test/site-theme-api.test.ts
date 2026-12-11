import { stubModule } from './support/next-navigation-stub';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AdminApiError } from '../src/lib/api/errors';

stubModule('@/lib/auth', { getAdminSession: async () => ({ accessToken: 'test-token', user: { role: 'admin' } }) });
stubModule('@/i18n/server', { getLocale: async () => 'en' });

it('listThemes rejects malformed HTTP 200 responses so the page enters its error state', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>bad gateway</html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  }));
  const { listThemes } = await import('../src/lib/api/admin');
  await assert.rejects(
    () => listThemes(),
    (error: unknown) => error instanceof AdminApiError && error.status === 502,
  );
});
