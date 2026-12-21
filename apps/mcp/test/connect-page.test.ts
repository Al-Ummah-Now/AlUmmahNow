/**
 * The /connect pages (src/connect-page.ts): the error/info card family on the Fawanees theme and its lantern
 * street, under the shared header. The files in public/ are byte copies of their sources: re-copy a file
 * when this test names it.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brandOf } from '@al-ummah/tenancy';
import { CONNECT_COPY, renderConnectPage, siteLinks } from '../src/connect-page';

const at = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const read = (p: string) => readFileSync(at(p));

describe('public/ copies', () => {
	test('each shared file equals its source', () => {
		const copies: [string, string][] = [
			['public/aun-nav/aun-nav.css', '../../packages/fanous-tokens/nav/aun-nav.css'],
			['public/aun-nav/icons/www.webp', '../../packages/fanous-tokens/nav/icons/www.webp'],
			['public/aun-nav/icons/videos.webp', '../../packages/fanous-tokens/nav/icons/videos.webp'],
			['public/errors/aun-error-page.css', '../../packages/fanous-tokens/errors/aun-error-page.css'],
			['public/fanous/fanous-street.css', '../../packages/fanous-tokens/street/fanous-street.css'],
			['public/brand/logo-64.webp', '../web/public/brand/logo-64.webp'],
			['public/favicon.ico', '../web/public/favicon.ico'],
			...readdirSync(at('../web/public/fanous/street')).map((f): [string, string] => [`public/fanous/street/${f}`, `../web/public/fanous/street/${f}`]),
		];
		for (const [copy, source] of copies) assert.ok(read(copy).equals(read(source)), `${copy} is not ${source}: copy it again`);
	});

	test('fawanees.css is the videos site’s Fawanees theme (site-themes.css from its block to the end)', () => {
		const site = read('../web/src/theme/site-themes.css').toString();
		const start = site.indexOf(":root, html[data-theme='fawanees'] {");
		assert.ok(start > 0);
		assert.equal(read('public/fanous/fawanees.css').toString(), site.slice(start), 'copy it again: tail -n +<line> site-themes.css');
		assert.match(site.slice(start), /--fanous-street-on: 1;/);
	});
});

describe('the page', () => {
	const base = { brand: brandOf(), lang: 'en' as const, environment: 'production', issuer: 'https://auth.alummahnow.net', docsUrl: 'https://alummahnow.dev/en/agents/', otherLangHref: '/connect/notice?k=gone&lang=ar' };

	test('header, card, way back and assets', () => {
		const html = renderConnectPage({ ...base, kind: 'gone', primary: { label: 'Back to Al Ummah Now', href: 'https://videos.alummahnow.net/en', testId: 'connect-back' } });
		for (const sheet of ['/fanous/fawanees.css', '/fanous/fanous-street.css', '/aun-nav/aun-nav.css', '/errors/aun-error-page.css', '/connect.css']) assert.ok(html.includes(`href="${sheet}?v=`), sheet);
		assert.match(html, /<html lang="en" dir="ltr" data-theme="fawanees" class="fanous-street">/);
		assert.match(html, /<script src="\/connect-mode\.js\?v=\d+"><\/script>/);
		assert.match(html, /<a class="aun-brand" href="https:\/\/videos\.alummahnow\.net\/en">/);
		assert.match(html, /<a class="aun-lang" href="\/connect\/notice\?k=gone&amp;lang=ar" hreflang="ar">/);
		assert.match(html, /id="mode-toggle"[^>]*data-label-dark="Switch to dark mode" data-label-light="Switch to light mode" hidden/);
		assert.match(html, /<section class="ep-card"/);
		assert.match(html, /<a href="https:\/\/www\.alummahnow\.net\/en\/"><img src="\/aun-nav\/icons\/www\.webp"/);
		assert.match(html, /href="https:\/\/alummahnow\.dev\/en\/agents\/" data-testid="connect-help"/);
		assert.doesNotMatch(html, /style="|<style|localhost|\.qa\./, 'no inline styles (CSP), no test hosts');
	});

	test('an app name is escaped in the title, the heading and the body', () => {
		const label = '<script>x</script> & "App"';
		const html = renderConnectPage({ ...base, kind: 'continue', values: { label, host: 'example.com' }, primary: { label: 'Continue', post: { e: 'n' }, testId: 'connect-continue' } });
		assert.match(html, /<title>Continue to &lt;script&gt;x&lt;\/script&gt; &amp; &quot;App&quot; \| Al Ummah Now<\/title>/);
		assert.doesNotMatch(html, /<script>x/);
	});

	test('a QA page links QA’s sites and shows the QA badge', () => {
		const html = renderConnectPage({ ...base, environment: 'qa', issuer: 'https://auth.qa.alummahnow.net', kind: 'gone', primary: { label: 'x', href: '/', testId: 't' } });
		assert.match(html, /class="aun-env"/);
		assert.deepEqual(siteLinks('https://auth.qa.alummahnow.net', 'ar', brandOf()), { www: 'https://www.qa.alummahnow.net/ar/', videos: 'https://videos.qa.alummahnow.net/ar' });
	});

	test('the copy: every key in both languages; Arabic without Latin digits, «الأمة الآن» for the name', () => {
		for (const [key, copy] of Object.entries(CONNECT_COPY)) {
			assert.ok(copy.en && copy.ar, key);
			assert.doesNotMatch(copy.ar, /[0-9]/, key);
			assert.doesNotMatch(copy.ar, /Al Ummah/, key);
		}
	});

	test('the connect stylesheet sizes every box border-box (the card fits a phone)', () => {
		assert.match(read('public/connect.css').toString(), /\*, \*::before, \*::after \{ box-sizing: border-box; \}/);
	});
});
