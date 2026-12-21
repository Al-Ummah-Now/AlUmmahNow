/**
 * Playback failures on the Errors item and their history page (owner 2026-12-20: "always record the
 * request and response"; "we need to know which is which"): the real-viewer / bot split with
 * statuses, the latest real viewer's attempt first, an opaque answer said in words (never a made-up
 * status), and the history link. en and ar.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
(globalThis as unknown as { React: unknown }).React = React;
import type { PlaybackFailureRecord } from '@al-ummah/shared-types';
import { PlaybackFailuresPanel, currentAttempt, playbackFailuresHref, statusList } from '../src/components/media/PlaybackFailures';
import { createTranslator } from '../src/i18n/translate';
import { renderStatic } from './support/render';

const VID = '00000000-0000-4000-8000-000000000001';
const rec = (over: Partial<PlaybackFailureRecord>): PlaybackFailureRecord => ({
  id: 'f1', videoId: VID, client: 'bot', surface: 'bot', receivedAt: '2026-12-20T10:00:01.000Z', at: '2026-12-20T10:00:00.000Z', provider: 'bunny', reason: 'manifest_4xx',
  request: { method: 'GET', url: 'https://vz-x.b-cdn.net/[signed, expires 2026-12-20T16:00:00.000Z, valid at request: yes]/v/playlist.m3u8', refererOrigin: 'https://videos.alummahnow.net', userAgent: 'Mozilla/5.0 Firefox/150.0' },
  response: { status: 403, statusText: 'Forbidden', headers: { server: 'BunnyCDN-DE1', 'cdn-requestid': 'abc' }, body: '<html>403 Forbidden</html>', timingMs: 120 },
  ...over,
});
const split = { viewer: { total: 2, byStatus: { '403': 2 } }, bot: { total: 14, byStatus: { '403': 12, none: 2 } }, unknown: { total: 0, byStatus: {} } };

describe('playback failures', () => {
  it('lists statuses most seen first; the latest real viewer attempt comes first', () => {
    assert.equal(statusList({ '404': 1, '403': 3, none: 1 }, 'en', 'no status', ', '), '403 ×3, 404 ×1, no status ×1');
    assert.equal(statusList({ '403': 12, none: 2 }, 'ar', 'بلا حالة', '، '), '٤٠٣ ×١٢، بلا حالة ×٢');
    const items = [rec({ id: 'b' }), rec({ id: 'v', client: 'viewer', surface: 'web' }), rec({ id: 'v2', client: 'viewer' })];
    assert.equal(currentAttempt(items)?.id, 'v');
    assert.equal(currentAttempt([rec({ id: 'b' })])?.id, 'b');
    assert.equal(currentAttempt([]), null);
    assert.equal(playbackFailuresHref(VID), `/media/playback-failures/${VID}`);
  });

  it('the Errors item shows the split, the request and response, and the history link (en)', () => {
    const t = createTranslator('en');
    const html = renderStatic(React.createElement(PlaybackFailuresPanel, { videoId: VID, view: { split, items: [rec({ client: 'viewer', surface: 'web' })] }, t, locale: 'en' }));
    assert.match(html, /Real viewers: 2 \(403 ×2\) · Bots: 14 \(403 ×12, no status ×2\)/);
    assert.match(html, /data-client="viewer"/);
    assert.match(html, /GET<\/bdi>/);
    assert.match(html, /https:\/\/vz-x\.b-cdn\.net\/\[signed, expires/);
    // The shared cells: a copy button on the addresses only (owner 2026-12-20), never on the user agent or a header
    const copies = [...html.matchAll(/data-copy-value="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(copies, [rec({}).request.url, 'https://videos.alummahnow.net']);
    assert.match(html, /403 Forbidden/);
    assert.match(html, /server: BunnyCDN-DE1/);
    assert.match(html, /120 ms/);
    assert.match(html, new RegExp(`href="/media/playback-failures/${VID}"`));
  });

  it('an opaque answer says the browser hid it, in Arabic too; a failed read says so', () => {
    const ar = createTranslator('ar');
    const opaque = rec({ response: { status: null, headers: {}, opaque: true } });
    const html = renderStatic(React.createElement(PlaybackFailuresPanel, { videoId: VID, view: { split, items: [opaque] }, t: ar, locale: 'ar' }));
    assert.match(html, /أخفى المتصفح الرد/);
    assert.match(html, /روبوتات/);
    assert.doesNotMatch(html, /data-testid="playback-response-status"[^]*?>0</);
    const failed = renderStatic(React.createElement(PlaybackFailuresPanel, { videoId: VID, view: null, t: createTranslator('en'), locale: 'en' }));
    assert.match(failed, /could not be loaded/);
  });
});
