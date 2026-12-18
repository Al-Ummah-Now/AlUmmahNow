/**
 * The error envelope (wiki AUN-FEATURES §5.2, decision O40): every error answer carries a stable
 * code, a localized message in the caller's language, an action and, when known, retryAfter and a
 * reference; no internals reach the caller; `feature_off` names the feature.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
	API_ERROR_CATALOGUE,
	buildErrorEnvelope,
	negotiateErrorLang,
	errorLangOf,
	parseApiError,
	FEATURE_OFF_BODY,
} from '@al-ummah/shared-types';
import { errorEnvelope } from '../src/middleware/error-envelope';
import { errorHandler } from '../src/middleware/error-handler';
import { featureOff } from '../src/lib/features/off';

const LATIN = /[A-Za-z]/;

describe('negotiateErrorLang', () => {
	it('follows the app language, then the URL, else English, and never the browser', () => {
		assert.equal(negotiateErrorLang('ar'), 'ar');
		assert.equal(negotiateErrorLang('ar_SA'), 'ar');
		assert.equal(negotiateErrorLang('en', 'https://x.example/api/a?lang=ar'), 'en');
		assert.equal(negotiateErrorLang(null, 'https://x.example/api/a?lang=ar'), 'ar');
		assert.equal(negotiateErrorLang('fr', 'https://x.example/ar/watch'), 'ar');
		assert.equal(negotiateErrorLang(undefined, '/en/x?lang=zz'), 'en');
		assert.equal(negotiateErrorLang(null, 'https://x.example/api/arabic'), 'en');
		assert.equal(negotiateErrorLang(undefined, undefined), 'en');
	});

	it('ignores Accept-Language: an Arabic browser on the English interface gets English', () => {
		const req = new Request('https://x.example/api/a', { headers: { 'Accept-Language': 'ar-EG,ar;q=0.9' } });
		assert.equal(errorLangOf(req), 'en');
		const chosen = new Request('https://x.example/api/a', { headers: { 'Accept-Language': 'ar', 'X-App-Locale': 'en' } });
		assert.equal(errorLangOf(chosen), 'en');
		assert.equal(errorLangOf(new Request('https://x.example/api/a', { headers: { 'X-App-Locale': 'ar' } })), 'ar');
	});
});

describe('the catalogue', () => {
	it('has both languages, whole sentences, the Arabic glossary and no Latin in Arabic', () => {
		for (const [code, entry] of Object.entries(API_ERROR_CATALOGUE)) {
			assert.match(code, /^[a-z][a-z0-9_]+$/);
			assert.match(entry.en, /[.]$/, `${code}.en ends in a full stop`);
			assert.match(entry.ar, /[.]$/, `${code}.ar ends in a full stop`);
			assert.ok(!/['"]/.test(entry.en), `${code}.en has a straight quote`);
			// {name} placeholders are filled with numbers in the answer's language (fillMessage)
			assert.ok(!LATIN.test(entry.ar.replace(/\{[a-zA-Z]+\}/g, '')), `${code}.ar has Latin letters`);
			assert.equal((entry.ar.match(/\{[a-zA-Z]+\}/g) ?? []).join(), (entry.en.match(/\{[a-zA-Z]+\}/g) ?? []).join(), `${code}: the same placeholders in en and ar`);
			assert.ok(!/[0-9,"]/.test(entry.ar), `${code}.ar has an ASCII digit, Latin comma or straight quote`);
			assert.ok(!/فيديو/.test(entry.ar), `${code}.ar uses «فيديو»`);
		}
	});
});

describe('buildErrorEnvelope', () => {
	it('keeps old fields and adds code, message, lang and action', () => {
		const out = buildErrorEnvelope({ success: false, error: 'Video not found' }, { status: 404, lang: 'ar' });
		assert.equal(out.code, 'not_found');
		assert.equal(out.message, API_ERROR_CATALOGUE.not_found.ar);
		assert.equal(out.lang, 'ar');
		assert.equal(out.action, 'none');
		assert.equal(out.error, 'Video not found');
	});

	it('reads a snake_case error as the code', () => {
		const out = buildErrorEnvelope({ success: false, error: 'rate_limited' }, { status: 429, lang: 'en', retryAfterHeader: '30' });
		assert.equal(out.code, 'rate_limited');
		assert.equal(out.action, 'retry');
		assert.equal(out.retryAfter, 30);
	});

	it('keeps an English endpoint message for an uncatalogued code, never for Arabic callers', () => {
		const body = { success: false, code: 'handle_taken', message: 'That handle is taken.' };
		assert.equal(buildErrorEnvelope(body, { status: 409, lang: 'en' }).message, 'That handle is taken.');
		const ar = buildErrorEnvelope(body, { status: 409, lang: 'ar' });
		assert.equal(ar.code, 'handle_taken');
		assert.equal(ar.message, API_ERROR_CATALOGUE.conflict.ar);
	});

	it('fills {limit} in the answer\'s language and drops a missing one', () => {
		const ar = buildErrorEnvelope({ success: false, code: 'agent_quota_daily', limit: 500 }, { status: 429, lang: 'ar' });
		assert.ok(ar.message.includes('٥٠٠'), ar.message);
		assert.ok(!ar.message.includes('{'), ar.message);
		const en = buildErrorEnvelope({ success: false, code: 'agent_quota_daily', limit: 1500 }, { status: 429, lang: 'en' });
		assert.equal(en.message, 'You’ve reached today’s limit of 1500 agent writes. Try again tomorrow.');
		const none = buildErrorEnvelope({ success: false, code: 'agent_quota_daily' }, { status: 429, lang: 'en' });
		assert.equal(none.message, 'You’ve reached today’s limit of agent writes. Try again tomorrow.');
	});

	it('keeps a message the endpoint already localized', () => {
		const out = buildErrorEnvelope({ success: false, code: 'x_y', message: 'نص', lang: 'ar' }, { status: 400, lang: 'en' });
		assert.equal(out.message, 'نص');
		assert.equal(out.lang, 'ar');
	});

	it('names the feature in feature_off', () => {
		const out = buildErrorEnvelope({ ...FEATURE_OFF_BODY, feature: 'live' }, { status: 404, lang: 'en' });
		assert.equal(out.code, 'feature_off');
		assert.equal(out.message, 'Live streaming isn’t available right now.');
		assert.equal(out.feature, 'live');
		assert.equal(out.action, 'none');
		const unknown = buildErrorEnvelope({ ...FEATURE_OFF_BODY, feature: 'nope' }, { status: 404, lang: 'ar' });
		assert.equal(unknown.message, 'هذه الميزة غير متاحة الآن.');
		assert.ok(!('feature' in unknown));
	});

	it('turns a chanfana field list into invalid_request', () => {
		const out = buildErrorEnvelope({ success: false, errors: [{ code: 'invalid_type', path: ['title'] }] }, { status: 400, lang: 'en' });
		assert.equal(out.code, 'invalid_request');
		assert.deepEqual(out.errors, [{ code: 'invalid_type', path: ['title'] }]);
	});

	it('never shows a 5xx endpoint message, and asks to sign in on 401', () => {
		const five = buildErrorEnvelope({ success: false, error: 'D1_ERROR: no such table', message: 'D1_ERROR: no such table' }, { status: 500, lang: 'en', referenceHeader: 'ERR-ABCD-EFGH' });
		assert.equal(five.code, 'server_error');
		assert.equal(five.message, API_ERROR_CATALOGUE.server_error.en);
		assert.equal(five.reference, 'ERR-ABCD-EFGH');
		assert.equal(five.error, 'Internal server error');
		assert.ok(!JSON.stringify(five).includes('D1_ERROR'));
		assert.equal(buildErrorEnvelope({ success: false, error: 'Unauthorized' }, { status: 401, lang: 'en' }).action, 'sign_in');
	});

	it('drops a non-https helpUrl and a bad action', () => {
		const out = buildErrorEnvelope({ success: false, code: 'forbidden', helpUrl: 'javascript:alert(1)', action: 'explode' }, { status: 403, lang: 'en' });
		assert.ok(!('helpUrl' in out));
		assert.equal(out.action, 'none');
	});
});

describe('parseApiError', () => {
	it('reads an envelope and degrades on anything else', () => {
		const p = parseApiError(404, { success: false, code: 'feature_off', message: 'x.', lang: 'en', action: 'none', feature: 'live' });
		assert.equal(p.code, 'feature_off');
		assert.equal(p.message, 'x.');
		assert.equal(p.feature, 'live');
		const old = parseApiError(500, { error: 'Internal server error' });
		assert.equal(old.code, 'http_500');
		assert.equal(old.message, undefined);
		assert.equal(parseApiError(502, 'Bad gateway').code, 'http_502');
	});
});

describe('errorEnvelope middleware', () => {
	const app = new Hono();
	app.onError(errorHandler);
	app.use('*', errorEnvelope);
	app.get('/ok', (c) => c.json({ success: true }));
	app.get('/off', (c) => featureOff(c, 'upload'));
	app.get('/limited', (c) => c.json({ success: false, error: 'rate_limited' }, 429, { 'Retry-After': '12' }));
	app.get('/boom', () => {
		throw new Error('secret binding SEARCH_DB exploded');
	});
	app.get('/text', (c) => c.text('nope', 400));
	app.get('/list', (c) => c.json([1, 2], 400));

	const get = (path: string, headers: Record<string, string> = {}) => app.request(`https://videos.api.example${path}`, { headers });

	it('leaves successes alone', async () => {
		const res = await get('/ok');
		assert.deepEqual(await res.json(), { success: true });
		assert.equal(res.headers.get('vary'), null);
	});

	it('localizes feature_off and keeps the 404 and no-store', async () => {
		const res = await get('/off', { 'X-App-Locale': 'ar' });
		assert.equal(res.status, 404);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.match(res.headers.get('vary') ?? '', /X-App-Locale/);
		assert.doesNotMatch(res.headers.get('vary') ?? '', /Accept-Language/);
		assert.equal(res.headers.get('content-language'), 'ar');
		const body = await res.json();
		assert.equal(body.code, 'feature_off');
		assert.equal(body.feature, 'upload');
		assert.equal(body.lang, 'ar');
		assert.ok(body.message.length > 0 && !LATIN.test(body.message));
	});

	it('answers in English for an Arabic browser that chose no language', async () => {
		const en = await (await get('/limited', { 'Accept-Language': 'ar' })).json();
		assert.equal(en.lang, 'en');
		const body = await (await get('/limited?lang=ar')).json();
		assert.equal(body.lang, 'ar');
		assert.equal(body.retryAfter, 12);
		assert.equal(body.action, 'retry');
	});

	it('wraps a thrown error without leaking it', async () => {
		const res = await get('/boom');
		assert.equal(res.status, 500);
		const text = await res.text();
		assert.ok(!text.includes('SEARCH_DB'), text);
		const body = JSON.parse(text);
		assert.equal(body.code, 'server_error');
		assert.equal(body.action, 'retry');
		assert.equal(body.error, 'Internal server error');
		assert.equal(body.reference, res.headers.get('x-error-ref'));
	});

	it('a URL that only names localhost is not development (no debug, no stack)', async () => {
		const res = await get('/boom?next=http://localhost/x');
		const text = await res.text();
		assert.ok(!text.includes('debug') && !text.includes('SEARCH_DB') && !text.includes('stack'), text);
	});

	it('leaves non-JSON and non-object bodies alone', async () => {
		assert.equal(await (await get('/text')).text(), 'nope');
		assert.deepEqual(await (await get('/list')).json(), [1, 2]);
	});
});
