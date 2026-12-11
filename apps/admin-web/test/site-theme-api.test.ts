import { stubModule } from './support/next-navigation-stub';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AdminApiError } from '../src/lib/api/errors';

stubModule('@/lib/auth', { getAdminSession: async () => ({ accessToken: 'test-token', user: { role: 'admin' } }) });
stubModule('@/i18n/server', { getLocale: async () => 'en' });

for (const [label, body, contentType] of [
  ['HTML body', '<html>bad gateway</html>', 'text/html'],
  ['JSON null', 'null', 'application/json'],
  ['empty object', '{}', 'application/json'],
  ['non-array themes', JSON.stringify({ success: true, result: { themes: null } }), 'application/json'],
] as const) {
  it(`listThemes rejects malformed HTTP 200 (${label}) with AdminApiError(502)`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(body, {
      status: 200,
      headers: { 'Content-Type': contentType },
    }));
    const { listThemes } = await import('../src/lib/api/admin');
    await assert.rejects(
      () => listThemes(),
      (error: unknown) => error instanceof AdminApiError && error.status === 502,
    );
  });
}
