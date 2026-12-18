/**
 * Navigation-hop diagnostics and retry/slowness decisions for release sign-in
 * timeouts (#1655): never leaks OAuth codes/state/query parameters, keeps
 * TimeoutError classification for real Playwright expect.poll error shapes so
 * admin-session.ts / provider-retry.ts still retry timeouts, warns on slow
 * passes (>15 s), and never re-submits a one-time email code after a POST hop.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	canRetryEmailCode,
	formatNavHop,
	formatSlowLeaveWarning,
	safeUrlPath,
	withNavChain,
} from '../../../apps/web/e2e/release/nav-hops.ts';
import { decideAfterFailure, isTimeout, SLOW_MS } from '../../../apps/web/e2e/release/provider-rules.ts';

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

	it('preserves TimeoutError classification for real Playwright expect.poll errors (name Error, timeout on a later line)', () => {
		const raw = new Error(
			[
				'expect(received).not.toBe(expected) // Object.is equality',
				'',
				'Expected: not "https://auth.stage.alummahnow.net"',
				'',
				'Call log:',
				'  - Expect "poll" with timeout 30000ms',
				'  - Timeout 30000ms exceeded.',
			].join('\n'),
		);
		assert.equal(raw.name, 'Error');

		const wrapped = withNavChain(
			'email code submit did not leave auth',
			'https://auth.stage.alummahnow.net/password/register?code=999999',
			['0.1s POST https://auth.stage.alummahnow.net/password/register'],
			raw,
		);
		assert.equal(wrapped.name, 'TimeoutError');
		assert.equal(isTimeout(wrapped), true);
		assert.equal(decideAfterFailure(1, wrapped, []), 'retry');
		assert.match(wrapped.message, /Timeout 30000ms exceeded/);
		assert.match(wrapped.message, /now https:\/\/auth\.stage\.alummahnow\.net\/password\/register\)/);
		assert.doesNotMatch(wrapped.message, /999999/);
		assert.match(wrapped.message, /Chain: 0\.1s POST https:\/\/auth\.stage\.alummahnow\.net\/password\/register/);
	});

	it('does not misclassify a non-timeout Error as a timeout', () => {
		const raw = new Error('Unexpected navigation failure\nInvalid response body');
		const wrapped = withNavChain(
			'password sign-in did not leave auth',
			'https://auth.stage.alummahnow.net/password/authorize?state=secret',
			[],
			raw,
		);
		assert.equal(wrapped.name, 'Error');
		assert.equal(isTimeout(wrapped), false);
		assert.match(wrapped.message, /Chain: \(none\)/);
		assert.doesNotMatch(wrapped.message, /secret/);
	});

	it('warns with a sanitized hop chain only when leaving Auth exceeds SLOW_MS (15 s)', () => {
		assert.equal(
			formatSlowLeaveWarning('email code submit left auth slowly', SLOW_MS, 'https://admin.stage.alummahnow.net/access-denied', [], SLOW_MS),
			null,
		);
		const warning = formatSlowLeaveWarning(
			'email code submit left auth slowly',
			16_460,
			'https://admin.stage.alummahnow.net/api/callback?code=secret&state=nonce',
			[
				'0.1s POST https://auth.stage.alummahnow.net/password/register',
				'16.2s GET https://admin.stage.alummahnow.net/api/callback',
			],
			SLOW_MS,
		);
		assert.ok(warning);
		assert.match(warning, /16\.5s/);
		assert.match(warning, /now https:\/\/admin\.stage\.alummahnow\.net\/api\/callback\)/);
		assert.doesNotMatch(warning, /secret|nonce/);
		assert.match(warning, /Chain: 0\.1s POST .* -> 16\.2s GET .*/);
	});

	it('never retries submitting the same one-time email code once a POST hop has been sent', () => {
		assert.equal(canRetryEmailCode({ attempt: 1, maxAttempts: 3, codeVisible: true, postSent: false }), true);
		assert.equal(canRetryEmailCode({ attempt: 2, maxAttempts: 3, codeVisible: true, postSent: false }), true);
		assert.equal(canRetryEmailCode({ attempt: 3, maxAttempts: 3, codeVisible: true, postSent: false }), false);
		assert.equal(canRetryEmailCode({ attempt: 1, maxAttempts: 3, codeVisible: false, postSent: false }), false);
		assert.equal(canRetryEmailCode({ attempt: 1, maxAttempts: 3, codeVisible: true, postSent: true }), false);
	});
});
