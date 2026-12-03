/**
 * The /connect relay's sign-in check (wiki AUN-AGENTS §5.4, AlUmmahNow#2273): the browser opening a
 * relay link must be signed in as the person who asked for it.
 */
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/index';
import { BROWSER_COOKIE, createConnectLink } from '../src/connect';
import { cookieOf, fakeConnectAuth, makeEnv, openRelay, resetAll } from './helpers';

beforeEach(resetAll);

const GOOGLE = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s3cret';
const CALLBACK = 'https://mcp.qa.alummahnow.net/connect/callback';

async function link(env = makeEnv(), lang: 'en' | 'ar' = 'en') {
	const url = await createConnectLink(env, { sub: 'usr_1', url: GOOGLE, lang, label: 'YouTube' });
	return { env, url: url!, nonce: new URL(url!).searchParams.get('e')! };
}

const post = (nonce: string, cookie?: string, extra: Record<string, string> = {}) => {
	const form = new FormData();
	form.set('e', nonce);
	for (const [k, v] of Object.entries(extra)) form.set(k, v);
	return new Request('https://mcp.qa.alummahnow.net/connect', { method: 'POST', body: form, headers: cookie ? { Cookie: cookie } : {} });
};

describe('the sign-in check before the page', () => {
	test('GET sends the browser to Auth as the gateway, silently, with PKCE; nothing is used up', async () => {
		const { env, url } = await link(makeEnv(), 'ar');
		const res = await route(new Request(url), env);
		assert.equal(res.status, 302);
		const to = new URL(res.headers.get('Location')!);
		assert.equal(to.origin + to.pathname, 'https://auth.qa.alummahnow.net/authorize');
		assert.equal(to.searchParams.get('client_id'), 'mcp-gateway-qa');
		assert.equal(to.searchParams.get('redirect_uri'), CALLBACK);
		assert.equal(to.searchParams.get('response_type'), 'code');
		assert.equal(to.searchParams.get('scope'), 'openid');
		assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
		assert.match(to.searchParams.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(to.searchParams.get('prompt'), 'none');
		assert.equal(to.searchParams.get('lang'), 'ar');
		assert.equal(to.searchParams.get('resource'), null, 'no resource: no consent screen, no API token');
		const cookie = res.headers.get('Set-Cookie')!;
		assert.match(cookie, new RegExp(`^${BROWSER_COOKIE}=[A-Za-z0-9_-]{32}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$`));
		assert.ok(!to.toString().includes(GOOGLE) && !to.toString().includes('s3cret'), 'the other site’s link stays on the server');
	});

	test('the person who asked: Continue page, then POST from that browser uses the link up', async () => {
		const { env, url, nonce } = await link();
		const { back, page, cookie, auth } = await openRelay(route, env, url, 'usr_1');
		assert.equal(back.status, 303);
		assert.equal(back.headers.get('Location'), `${url}&lang=en`);
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /<h1 class="ep-title" id="ep-title">Continue to <bdi>YouTube<\/bdi><\/h1>/);
		// Continue (filled, last) and Cancel, both posting the nonce; nothing names the other site's link
		assert.match(html, /<form method="post" action="\/connect" class="cn-form"><input type="hidden" name="e" value="[A-Za-z0-9_-]{32}"><input type="hidden" name="cancel" value="1">/);
		assert.match(html, /data-testid="connect-cancel">.*<form method="post" action="\/connect" class="cn-form"><input type="hidden" name="e" value="[A-Za-z0-9_-]{32}"><button type="submit" class="ep-btn ep-btn-primary" data-testid="connect-continue">/s);
		assert.doesNotMatch(html, /s3cret/);
		// The code went to Auth with the gateway's secret and the verifier
		const sent = new URLSearchParams(auth.calls[0]!.body);
		assert.equal(sent.get('grant_type'), 'authorization_code');
		assert.equal(sent.get('redirect_uri'), CALLBACK);
		assert.match(sent.get('code_verifier')!, /^[A-Za-z0-9_-]{43}$/);
		assert.match(auth.calls[0]!.headers.get('Authorization')!, /^Basic /);

		// Another browser (no cookie) is sent through the check, the link stays
		const stranger = await route(post(nonce), env);
		assert.equal(stranger.status, 303);
		assert.equal(stranger.headers.get('Location'), `${url}&lang=en`);
		const go = await route(post(nonce, cookie), env);
		assert.equal(go.status, 303);
		assert.equal(go.headers.get('Location'), GOOGLE);
		assert.equal((await route(post(nonce, cookie), env)).status, 410);
	});

	test('someone else signed in: 403 identity_mismatch; this browser cannot continue, the link stays for its person', async () => {
		const { env, url, nonce } = await link();
		const { page, cookie } = await openRelay(route, env, url, 'usr_attacker_target');
		assert.equal(page.status, 403);
		const html = await page.text();
		assert.match(html, /data-error="identity_mismatch"/);
		assert.match(html, /Signed in as someone else/);
		assert.doesNotMatch(html, /accounts\.google\.com/);
		// Sign in as someone else: Auth's account chooser; the way back to the videos site
		assert.match(html, new RegExp(`href="/connect\\?e=${nonce}&amp;switch=1&amp;lang=en" class="ep-btn ep-btn-primary" data-testid="connect-switch"`));
		assert.match(html, /href="https:\/\/videos\.qa\.alummahnow\.net\/en" class="ep-btn ep-btn-secondary" data-testid="connect-back"/);
		// This browser is not let through (no Continue page, no redirect to the other site)
		const again = await route(new Request(url, { headers: { Cookie: cookie } }), env);
		assert.equal(again.status, 302);
		assert.match(again.headers.get('Location')!, /^https:\/\/auth\.qa\.alummahnow\.net\/authorize\?/);
		assert.equal((await route(post(nonce, cookie), env)).status, 303);
		assert.notEqual((await route(post(nonce, cookie), env)).headers.get('Location'), GOOGLE);
		const chooser = await route(new Request(`${url}&switch=1`, { headers: { Cookie: cookie } }), env);
		assert.equal(new URL(chooser.headers.get('Location')!).searchParams.get('prompt'), 'select_account');
		// Its own person still gets through
		assert.equal((await openRelay(route, env, url, 'usr_1')).page.status, 200);
	});

	test('Arabic mismatch page in the language of the person who asked, Eastern Arabic digits only', async () => {
		const { env, url } = await link(makeEnv(), 'ar');
		const { page } = await openRelay(route, env, url, 'usr_2');
		const html = await page.text();
		assert.match(html, /<html lang="ar" dir="rtl"/);
		assert.match(html, /أنت مسجّل الدخول بحساب آخر/);
		assert.match(html, /تسجيل الدخول بحساب آخر/);
		assert.match(html, /العودة إلى الأمة الآن/);
		const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)![1]!;
		const text = main.replace(/<[^>]+>/g, ' ');
		assert.doesNotMatch(text, /[0-9]/);
	});

	test('the language button keeps the page: a notice in the other language, a Continue page with ?lang=', async () => {
		const { env, url, nonce } = await link();
		const { page, cookie } = await openRelay(route, env, url, 'usr_9');
		const html = await page.text();
		const other = /<a class="aun-lang" href="([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, '&');
		assert.equal(other, `/connect/notice?k=mismatch&e=${nonce}&lang=ar`);
		const ar = await route(new Request(`https://mcp.qa.alummahnow.net${other}`), env);
		assert.equal(ar.status, 403);
		const arHtml = await ar.text();
		assert.match(arHtml, /dir="rtl"/);
		assert.match(arHtml, new RegExp(`href="/connect\\?e=${nonce}&amp;switch=1&amp;lang=ar"`));
		void cookie;
		const own = await openRelay(route, env, url, 'usr_1');
		const ownHtml = await own.page.text();
		assert.match(ownHtml, new RegExp(`<a class="aun-lang" href="/connect\\?e=${nonce}&amp;lang=ar"`));
		const arContinue = await route(new Request(`${url}&lang=ar`, { headers: { Cookie: own.cookie } }), env);
		assert.match(await arContinue.text(), /المتابعة إلى <bdi>YouTube<\/bdi>/);
	});

	test('Cancel ends the link from the checked browser: nothing is connected', async () => {
		const { env, url, nonce } = await link();
		const { cookie } = await openRelay(route, env, url, 'usr_1');
		const res = await route(post(nonce, cookie, { cancel: '1', lang: 'en' }), env);
		assert.equal(res.status, 200);
		const html = await res.text();
		assert.match(html, /data-kind="cancelled"/);
		assert.match(html, /Nothing was connected/);
		assert.equal((await route(post(nonce, cookie), env)).status, 410);
	});

	test('not signed in: one real sign-in (no prompt=none), then a second refusal is a page, not a loop', async () => {
		const { env, url } = await link();
		const start = await route(new Request(url), env);
		const cookie = cookieOf(start);
		const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
		const again = await route(new Request(`${CALLBACK}?error=login_required&state=${state}`, { headers: { Cookie: cookie } }), env);
		assert.equal(again.status, 302);
		const to = new URL(again.headers.get('Location')!);
		assert.equal(to.searchParams.get('prompt'), null);
		assert.equal(again.headers.get('Set-Cookie'), null, 'the same browser keeps its cookie');
		const refused = await route(new Request(`${CALLBACK}?error=access_denied&state=${to.searchParams.get('state')}`, { headers: { Cookie: cookie } }), env);
		assert.equal(refused.status, 403);
		const html = await refused.text();
		assert.match(html, /data-error="login_required"/);
		// A real Sign in button: Auth's sign-in form again
		const signIn = /href="([^"]+)" class="ep-btn ep-btn-primary" data-testid="connect-signin"/.exec(html)![1]!.replace(/&amp;/g, '&');
		const form = await route(new Request(`https://mcp.qa.alummahnow.net${signIn}`, { headers: { Cookie: cookie } }), env);
		assert.equal(form.status, 302);
		assert.equal(new URL(form.headers.get('Location')!).searchParams.get('prompt'), null);
		// The link is still there for the right person
		assert.equal((await openRelay(route, env, url, 'usr_1')).page.status, 200);
	});

	test('the callback only finishes in the browser that started it, once', async () => {
		const { env, url } = await link();
		const start = await route(new Request(url), env);
		const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
		const auth = fakeConnectAuth('usr_1');
		const other = await route(new Request(`${CALLBACK}?code=c&state=${state}`, { headers: { Cookie: `${BROWSER_COOKIE}=${'x'.repeat(32)}` } }), env, auth);
		assert.equal(other.status, 403);
		assert.equal(auth.calls.length, 0, 'no code exchange for another browser');
		const replay = await route(new Request(`${CALLBACK}?code=c&state=${state}`, { headers: { Cookie: cookieOf(start) } }), env, auth);
		assert.equal(replay.status, 410, 'the state is used up');
		assert.equal((await route(new Request(`${CALLBACK}?code=c&state=nope`), env)).status, 410);
	});

	test('a token that is not the gateway’s own, or Auth refusing the code: 503, the link stays', async () => {
		for (const auth of [fakeConnectAuth('usr_1', { aud: 'https://mcp.qa.alummahnow.net/mcp' }), fakeConnectAuth('usr_1', { status: 400 })]) {
			const { env, url } = await link();
			const start = await route(new Request(url), env);
			const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
			const res = await route(new Request(`${CALLBACK}?code=c&state=${state}`, { headers: { Cookie: cookieOf(start) } }), env, auth);
			assert.equal(res.status, 503);
			assert.equal((await openRelay(route, env, url, 'usr_1')).page.status, 200);
		}
	});

	test('not configured: no page without the check (503), and a HEAD starts nothing', async () => {
		const env = makeEnv({ AGENT_MCP_CLIENT_ID: undefined });
		const { url } = await link(env);
		assert.equal((await route(new Request(url), env)).status, 503);
		const head = await route(new Request(url, { method: 'HEAD' }), makeEnv());
		assert.equal(head.headers.get('Location'), null);
	});
});
