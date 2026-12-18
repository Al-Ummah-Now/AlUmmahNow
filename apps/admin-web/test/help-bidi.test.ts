/**
 * Latin runs in Arabic help text stay whole and in reading order (components/help/bidi.tsx; owner review
 * 2026-12-16: "SHA-256" broke at its hyphen in the Arabic fingerprints tip). Each run is a <bdi dir="ltr">
 * that does not wrap; English text is left as it is.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LATIN_NOWRAP_MAX, bidiParts, isolateLatin } from '../src/components/help/bidi';
import { RichText } from '../src/components/help/RichText';
import { HelpContent } from '../src/components/help/HelpContent';

Object.assign(globalThis, { React });

const AR_TIP = 'Play Console‏ ← التطبيق‏ ← Test and release‏ ← App integrity‏ ← App signing: انسخ SHA-256 من App signing key certificate، ومن Upload key certificate. واحدة في كل سطر.';
const runs = (html: string) => [...html.matchAll(/<bdi dir="ltr" data-latin-run=""( class="whitespace-nowrap")?>([^<]*)<\/bdi>/g)].map((m) => ({ nowrap: !!m[1], text: m[2] }));

describe('help text: Latin runs in Arabic', () => {
  it('cuts Arabic text into whole Latin runs: console names, SHA-256, each path segment', () => {
    const latin = bidiParts(AR_TIP).filter((p) => p.latin).map((p) => p.text);
    assert.deepEqual(latin, ['Play Console', 'Test and release', 'App integrity', 'App signing', 'SHA-256', 'App signing key certificate', 'Upload key certificate']);
    assert.equal(bidiParts(AR_TIP).map((p) => p.text).join(''), AR_TIP, 'nothing is lost or reordered in the source');
  });

  it('keeps punctuation and Arabic outside the runs, and dotted ids, URLs and "&" names inside', () => {
    const latin = (t: string) => bidiParts(t).filter((p) => p.latin).map((p) => p.text);
    assert.deepEqual(latin('افتح developer.apple.com/account ثم Membership details.'), ['developer.apple.com/account', 'Membership details']);
    assert.deepEqual(latin('في Certificates, Identifiers & Profiles ← Identifiers'), ['Certificates', 'Identifiers & Profiles', 'Identifiers']);
    assert.deepEqual(latin('مثل net.alummahnow.viewer.'), ['net.alummahnow.viewer']);
  });

  it('leaves English text as it is', () => {
    const en = 'Play Console → the app → App signing: copy the SHA-256.';
    assert.deepEqual(bidiParts(en), [{ latin: false, text: en }]);
    assert.equal(isolateLatin(en), en);
    assert.equal(renderToStaticMarkup(React.createElement(RichText, { text: en })), en);
  });

  it('the popover and built-in guide text (RichText) isolate each run, unbroken', () => {
    const html = renderToStaticMarkup(React.createElement(RichText, { text: AR_TIP }));
    const found = runs(html);
    assert.deepEqual(found.map((r) => r.text), ['Play Console', 'Test and release', 'App integrity', 'App signing', 'SHA-256', 'App signing key certificate', 'Upload key certificate']);
    assert.ok(found.every((r) => r.nowrap), 'every short run is white-space: nowrap');
    assert.match(html, /انسخ <bdi[^>]*>SHA-256<\/bdi> من/);
  });

  it('code spans stay code, and a very long run is isolated but may wrap', () => {
    const html = renderToStaticMarkup(React.createElement(RichText, { text: 'القيمة `net.alummahnow.viewer.clip` في App Store Connect' }));
    assert.match(html, /<code dir="ltr"[^>]*>net\.alummahnow\.viewer\.clip<\/code>/);
    assert.deepEqual(runs(html).map((r) => r.text), ['App Store Connect']);
    const long = 'a'.repeat(LATIN_NOWRAP_MAX + 1);
    assert.deepEqual(runs(renderToStaticMarkup(React.createElement(RichText, { text: `كلمة ${long} كلمة` }))), [{ nowrap: false, text: long }]);
  });

  it('wiki articles (HelpContent) isolate runs in Arabic, also inside bold, and not in English', () => {
    const props = (locale: 'en' | 'ar') => ({
      blocks: [{ t: 'p', c: ['افتح ', { t: 'b', c: ['Test and release'] }, '‏ ← ', { t: 'b', c: ['App integrity'] }, ' وانسخ SHA-256.'] }],
      locale,
      labels: { reference: (n: number) => `ref ${n}`, opensInNewTab: 'new tab' },
    });
    const ar = renderToStaticMarkup(React.createElement(HelpContent as never, props('ar') as never));
    assert.deepEqual(runs(ar).map((r) => r.text), ['Test and release', 'App integrity', 'SHA-256']);
    const en = renderToStaticMarkup(React.createElement(HelpContent as never, props('en') as never));
    assert.equal(runs(en).length, 0);
  });
});
