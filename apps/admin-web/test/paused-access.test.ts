/** A paused brand's admin site (wiki AUN-TENANTS 4): open to a signed-in platform admin, the "back soon" page for anyone else. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { platformAdminSession } from '../src/lib/platform-admin-session';
import { LEGACY_ACCESS_COOKIE, LEGACY_REFRESH_COOKIE, SESSION_COOKIE_NAME, withRotatedTokens } from '../src/lib/session-cookie';

const verify = async (token: string) =>
  token.startsWith('good:') ? { subject: { properties: { id: 'usr_1', email: 'a@example.com', roles: token.slice(5).split(',') } } } : { err: { name: 'invalid' } };
const request = (cookie?: string) => new Request('https://admin.testbrand.test/', { headers: cookie ? { Cookie: `theme=dark; ${cookie}` } : {} });
const session = (accessToken: string) => `${SESSION_COOKIE_NAME}=${withRotatedTokens(undefined, { accessToken, refreshToken: 'r' })}`;

describe('platformAdminSession', () => {
  const check = (cookie?: string, revoked = false) => platformAdminSession(request(cookie), { verify, isRevoked: async () => revoked });

  it('a verified session that names a platform admin opens the admin', async () => {
    assert.equal(await check(session('good:Super Admin,Platform Admin')), true);
    assert.equal(await check(`${LEGACY_ACCESS_COOKIE}=good:platform_admin; ${LEGACY_REFRESH_COOKIE}=r`), true);
  });

  it('anyone else gets the page: the brand\'s own admins, a token that doesn\'t verify, a revoked one, no session', async () => {
    assert.equal(await check(session('good:Super Admin')), false);
    assert.equal(await check(session('forged:Platform Admin')), false);
    assert.equal(await check(session('good:Platform Admin'), true), false);
    assert.equal(await check(), false);
  });
});
