/**
 * Navigation-hop diagnostics for release sign-in timeouts (#1655):
 * never leaks OAuth codes/state/query parameters, and keeps TimeoutError classification
 * so admin-session.ts / provider-retry.ts still treat wrapped timeouts as timeouts.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatNavHop, safeUrlPath, withNavChain } from '../../../apps/web/e2e/release/nav-hops.ts';
import { isTimeout } from '../../../apps/web/e2e/release/provider-rules.ts';

describe('release sign-in navigation hop diagnostics (#1655)', () => {
	it('strips query parameters and hashes from URLs', () => {
		assert.equal(
			safeUrlPath('https://admin.stage.alummahnow.net/api/callback?code=secret123&state=nonce#frag'),
			'https://admin.stage.alummahnow.net/api/callback',
		);
		assert.equal(safeUrlPath('not a url'), '<invalid-url>');
	});

	it('formats method, elapsed seconds and sanitized path', () => {
		assert.equal(
			formatNavHop(1420, 'post', 'https://auth.stage.alummahnow.net/password/register?auth_flow=abc'),
			'1.4s POST https://auth.stage.alummahnow.net/password/register',
		);
		assert.equal(
			formatNavHop(-50, 'get', 'https://admin.stage.alummahnow.net/access-denied'),
			'0.0s GET https://admin.stage.alummahnow.net/access-denied',
		);
	});

	it('attaches the hop chain and preserves TimeoutError classification', () => {
		const raw = Object.assign(new Error('expect.poll failed\nTimeout 30000ms exceeded'), { name: 'TimeoutError' });
		const wrapped = withNavChain(
			'email code submit did not leave auth',
			'https://auth.stage.alummahnow.net/password/register?code=999999',
			['0.1s POST https://auth.stage.alummahnow.net/password/register', '1.8s GET https://admin.stage.alummahnow.net/api/callback'],
			raw,
		);
		assert.equal(wrapped.name, 'TimeoutError');
		assert.equal(isTimeout(wrapped), true);
		assert.match(wrapped.message, /now https:\/\/auth\.stage\.alummahnow\.net\/password\/register\)/);
		assert.doesNotMatch(wrapped.message, /999999/);
		assert.match(wrapped.message, /Chain: 0\.1s POST .* -> 1\.8s GET .*/);
	});
});
