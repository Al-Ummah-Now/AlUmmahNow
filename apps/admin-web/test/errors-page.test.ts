/**
 * Errors page: who sees it, which filters reach admin-api, which buttons a
 * role gets, where needs-action items link, and en/ar labels.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canManageErrors, canReadErrors } from '../src/lib/roles';
import { allErrorsBadgeCount, errorCausesQuery, groupItemsHref, groupItemsQuery, isQuiet, needsActionBadgeCount, parseGroupItemsView, reporterLabel } from '../src/app/(protected)/errors/filters';
import { errorGroupsQuery, errorsBadgeCount, errorsHref, hasErrorFilters, indexItemHref, jobProgress, parseErrorFilters, repairHref, searchedRef, thumbnailFixHref } from '../src/app/(protected)/errors/filters';
import { shapesMatch } from '@al-ummah/shared-types';
import { groupActionsFor, itemActionsFor, itemHref } from '../src/app/(protected)/errors/permissions';
import { countryName, sourceLabel } from '../src/app/(protected)/errors/origin';
import { createTranslator, getMessages } from '../src/i18n/translate';
import { CLIENT_SURFACES, DEVICE_CLASSES } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

import { fetchAdminResponse } from '../src/lib/api/response';
import { loadErrorsSection } from '../src/app/(protected)/errors/load-section';
import { logger } from '../src/lib/logger';

describe('Errors page partial results', () => {
  it('keeps other sections available when an upstream response dies mid-read', async (t) => {
    const log = t.mock.method(logger, 'error', () => {});
    const warn = t.mock.method(logger, 'warn', () => {});
    let reads = 0;
    const failure = new TypeError('Error in input stream');
    const interrupted = () => new Response(new ReadableStream({
      pull(stream) {
        if (reads++ % 2 === 0) stream.enqueue(new TextEncoder().encode('{"success":true,"result":'));
        else stream.error(failure);
      },
    }), { headers: { 'cf-ray': 'test-ray' } });
    const [processing, groups] = await Promise.all([
      loadErrorsSection('processing failures', () => fetchAdminResponse(async () => interrupted(), '/api/processing/errors?limit=25', 'GET', 'test-request')),
      loadErrorsSection('error groups', async () => ({ groups: ['group-1'], total: 1 })),
    ]);
    assert.equal(reads, 4);
    assert.equal(processing, null);
    assert.deepEqual(groups, { groups: ['group-1'], total: 1 });
    assert.equal(log.mock.callCount(), 2);
    assert.deepEqual(warn.mock.calls[0].arguments, [
      '[API Error] Could not read response body',
      { requestId: 'test-request', endpoint: '/api/processing/errors', method: 'GET', status: 200, ray: 'test-ray', attempt: 1, error: failure.message },
    ]);
  });

  it('retries an interrupted GET once and never replays a mutation or retries an HTTP response', async (t) => {
    t.mock.method(logger, 'warn', () => {});
    t.mock.method(logger, 'error', () => {});
    const run = (method: string, recovery: Response) => {
      const fetchResponse = t.mock.fn(async (retry: boolean) => {
        if (!retry) throw new TypeError('Network connection lost.');
        return recovery;
      });
      const result = fetchAdminResponse(fetchResponse, '/api/errors/groups', method, 'test-request');
      return { result, fetchResponse };
    };
    const get = run('GET', new Response('{}'));
    assert.equal((await get.result).text, '{}');
    assert.deepEqual(get.fetchResponse.mock.calls.map((call) => call.arguments), [[false], [true]]);

    const post = run('POST', new Response('{}'));
    await assert.rejects(post.result, { status: 503 });
    assert.equal(post.fetchResponse.mock.callCount(), 1);

    const refused = t.mock.fn(async () => new Response('{"success":false}', { status: 503 }));
    assert.equal((await fetchAdminResponse(refused, '/api/errors/groups', 'GET', 'test-request')).response.status, 503);
    assert.equal(refused.mock.callCount(), 1);
  });
});

const ARABIC = /[؀-ۿ]/;

describe('errors access (mirrors admin-api errors:read / errors:manage)', () => {
  it('is for admins and super admins, not moderators', () => {
    for (const role of ['admin', 'Super Admin', 'super_admin']) {
      assert.equal(canReadErrors(role), true, role);
      assert.equal(canManageErrors(role), true, role);
    }
    for (const role of ['moderator', 'user', undefined]) {
      assert.equal(canReadErrors(role), false, String(role));
      assert.equal(canManageErrors(role), false, String(role));
    }
  });
});

describe('errors list filters → admin-api query string', () => {
  it('passes every filter, the sort and the page window', () => {
    const f = parseErrorFilters({ app: 'web', environment: 'stage', release: 'abc123def456', status: 'new', from: '2026-11-01', to: '2026-11-09', q: '  TypeError ', sort: 'users', page: '3' });
    const q = new URLSearchParams(errorGroupsQuery(f));
    assert.deepEqual(Object.fromEntries(q), {
      app: 'web',
      environment: 'stage',
      release: 'abc123def456',
      status: 'new',
      from: '2026-11-01',
      to: '2026-11-09',
      q: 'TypeError',
      sort: 'users',
      limit: '10',
      offset: '20',
    });
  });

  it('drops values admin-api would reject and defaults the sort', () => {
    const f = parseErrorFilters({ app: 'cms', environment: 'Prod Env', release: 'a b', status: 'deleted', from: 'yesterday', sort: 'random', page: '-2' });
    assert.equal(errorGroupsQuery(f), 'sort=last_seen&limit=10&offset=0');
  });

  it('the Needs action tab filters on open items', () => {
    const f = parseErrorFilters({ tab: 'needs-action', sort: 'count' });
    assert.equal(f.needsAction, true);
    assert.equal(new URLSearchParams(errorGroupsQuery(f)).get('needsAction'), '1');
    assert.equal(errorsHref(f), '/errors?tab=needs-action&sort=count');
    assert.equal(errorsHref({ ...f, needsAction: false, sort: 'last_seen', page: 1 }), '/errors');
  });

  it('keeps the dead-letter page separate from the error group page and filters', () => {
    const f = parseErrorFilters({ tab: 'needs-action', app: 'processor', page: '2', deadLetterPage: '3' });
    assert.equal(f.deadLetterPage, 3);
    assert.equal(new URLSearchParams(errorGroupsQuery(f)).get('offset'), '10');
    assert.equal(errorsHref(f), '/errors?tab=needs-action&app=processor&page=2&deadLetterPage=3');
    assert.equal(parseErrorFilters({ deadLetterPage: '-1' }).deadLetterPage, 1);
  });

  it('filters by request origin (known surfaces only)', () => {
    const f = parseErrorFilters({ origin: 'ios' });
    assert.equal(f.origin, 'ios');
    assert.equal(new URLSearchParams(errorGroupsQuery(f)).get('origin'), 'ios');
    assert.equal(errorsHref(f), '/errors?origin=ios');
    assert.equal(hasErrorFilters(f), true);
    assert.equal(parseErrorFilters({ origin: 'nokia' }).origin, undefined);
  });

  it('a pasted reference, even typed loosely, jumps to its group', () => {
    assert.equal(searchedRef(parseErrorFilters({ q: 'err 3k9f 2b7q' })), 'ERR-3K9F-2B7Q');
    assert.equal(searchedRef(parseErrorFilters({ q: 'ERR-3K9F-2B7Q' })), 'ERR-3K9F-2B7Q');
    assert.equal(searchedRef(parseErrorFilters({ q: 'TypeError: x is undefined' })), null);
  });

  it('nav badge counts causes, not items, plus new errors without items (#2198)', () => {
    const counts = { new: 111, openActions: 435, openCauses: 9, newRecent: 49, newRecentWithoutItems: 41 };
    assert.equal(errorsBadgeCount(counts), 50, 'one cause with 170 items counts once');
    assert.equal(needsActionBadgeCount(counts), 9);
    assert.equal(allErrorsBadgeCount(counts), 49, 'quiet groups are not counted');
    assert.equal(errorsBadgeCount({ new: 3, openActions: 2 }), 5, 'an older admin-api: as before');
    assert.equal(needsActionBadgeCount({ openActions: 2 }), 2);
    assert.equal(errorsBadgeCount(null), 0);
  });

  it('the Needs action tab asks for causes with its own filters', () => {
    const f = parseErrorFilters({ tab: 'needs-action', app: 'processor', release: 'r1', status: 'new', from: '2026-11-30', page: '2' });
    assert.equal(errorCausesQuery(f), 'app=processor&from=2026-11-30&limit=10&offset=10');
    assert.equal(hasErrorFilters(parseErrorFilters({ tab: 'needs-action', release: 'r1' })), false, 'group-only filters do not apply to causes');
  });

  it('a group page shows one cause\'s items a page at a time', () => {
    const view = parseGroupItemsView({ cause: 'ec_0123456789abcdef', itemsPage: '3' });
    assert.deepEqual(view, { cause: 'ec_0123456789abcdef', itemsPage: 3 });
    assert.equal(groupItemsQuery(view), 'cause=ec_0123456789abcdef&itemsOffset=20&itemsLimit=10');
    assert.deepEqual(parseGroupItemsView({ cause: "x' OR 1", itemsPage: '-1' }), { cause: null, itemsPage: 1 });
    assert.equal(parseGroupItemsView({ cause: 'none' }).cause, 'none');
    assert.equal(groupItemsHref('eg_0123456789abcdef', 'ec_0123456789abcdef', 2), '/errors/eg_0123456789abcdef?cause=ec_0123456789abcdef&itemsPage=2#items');
    assert.equal(groupItemsHref('eg_0123456789abcdef', null), '/errors/eg_0123456789abcdef#items');
  });

  it('a new group without events for 7 days is quiet', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    assert.equal(isQuiet({ status: 'new', last_seen: '2026-11-24T11:00:00Z' }, now), true);
    assert.equal(isQuiet({ status: 'new', last_seen: '2026-11-25T13:00:00Z' }, now), false);
    assert.equal(isQuiet({ status: 'resolved', last_seen: '2026-11-01T00:00:00Z' }, now), false);
  });

  it("a reporter's English Retry label shows in English only; Arabic gets the translated Retry", () => {
    assert.equal(reporterLabel('Replay message', 'en'), 'Replay message');
    assert.equal(reporterLabel('Replay message', 'ar'), null);
    assert.equal(reporterLabel(null, 'en'), null);
  });
});

describe('errors actions are gated by errors:manage', () => {
  const group = { status: 'new' as const, assignee_id: null };

  it('read-only roles get no buttons', () => {
    assert.deepEqual(groupActionsFor('moderator', group, 'usr_1'), []);
    assert.deepEqual(itemActionsFor('moderator', { status: 'open', can_retry: true }), []);
  });

  it('managers get the buttons that fit the status', () => {
    assert.deepEqual(groupActionsFor('admin', group, 'usr_1'), ['acknowledge', 'resolve', 'ignore', 'assignMe', 'note']);
    assert.deepEqual(groupActionsFor('admin', { status: 'resolved', assignee_id: 'usr_1' }, 'usr_1'), ['reopen', 'unassign', 'note']);
    assert.deepEqual(groupActionsFor('admin', { status: 'acknowledged', assignee_id: 'usr_2' }, 'usr_1'), ['resolve', 'ignore', 'assignMe', 'unassign', 'note']);
    assert.deepEqual(groupActionsFor('super_admin', { status: 'ignored', assignee_id: null }, 'usr_1'), ['resolve', 'reopen', 'assignMe', 'note']);
  });

  it('Retry only when admin-api has a retry; nothing on closed items', () => {
    assert.deepEqual(itemActionsFor('admin', { status: 'open', can_retry: true }), ['retry', 'dismiss']);
    assert.deepEqual(itemActionsFor('admin', { status: 'open', can_retry: false }), ['dismiss']);
    assert.deepEqual(itemActionsFor('admin', { status: 'resolved', can_retry: true }), []);
    assert.deepEqual(itemActionsFor('admin', { status: 'dismissed', can_retry: true }), []);
  });

  it('child safety and CSAM case items are super admins’', () => {
    for (const item_key of ['child-safety-report:video:v', 'child-safety-reports:2026-11-24T01', 'child-safety-evidence:post:p', 'child-safety-retention', 'csam:case-1', 'csam-contain:case-1']) {
      assert.deepEqual(itemActionsFor('admin', { status: 'open', can_retry: true, item_key }), [], item_key);
      assert.deepEqual(itemActionsFor('super_admin', { status: 'open', can_retry: true, item_key }), ['retry', 'dismiss'], item_key);
    }
    assert.deepEqual(itemActionsFor('admin', { status: 'open', can_retry: false, item_key: 'browser:child-safety-x' }), ['dismiss']);
  });
});

describe('needs-action item links', () => {
  const web = 'https://alummahnow.net';
  it('uses item_url (admin path or our https hosts only)', () => {
    assert.equal(itemHref({ item_url: '/contact/ct_1', item_type: null, item_id: null }, web, 'en'), '/contact/ct_1');
    assert.equal(itemHref({ item_url: 'https://cms.alummahnow.net/x', item_type: null, item_id: null }, web, 'en'), 'https://cms.alummahnow.net/x');
    assert.equal(itemHref({ item_url: 'https://evil.example/x', item_type: null, item_id: null }, web, 'en'), null);
    assert.equal(itemHref({ item_url: '//evil.example/x', item_type: null, item_id: null }, web, 'en'), null);
    assert.equal(itemHref({ item_url: 'javascript:alert(1)', item_type: null, item_id: null }, web, 'en'), null);
  });

  it('falls back to the public video page for a video', () => {
    assert.equal(itemHref({ item_url: null, item_type: 'video', item_id: 'vid 1' }, `${web}/`, 'ar'), 'https://alummahnow.net/ar/video/vid%201');
    assert.equal(itemHref({ item_url: null, item_type: 'email', item_id: 'x' }, web, 'en'), null);
  });
});

describe('errors labels', () => {
  it('every errors string exists in Arabic, translated', () => {
    for (const ns of ['errorsPage', 'errorStatus', 'itemStatus', 'itemSource', 'errorActivity', 'originSurface', 'originDevice', 'originSource'] as const) {
      const enNs = en[ns] as unknown as Record<string, unknown>;
      // As shown: with the brand's name in place of {brand}
      const arNs = getMessages('ar')[ns] as unknown as Record<string, unknown>;
      assert.deepEqual(Object.keys(arNs).sort(), Object.keys(enNs).sort(), ns);
      for (const [key, value] of Object.entries(arNs)) {
        if (key === 'timelineHour') continue;
        // Plural forms (repeated.one, .few, ...) are a nested object: every form is checked
        const forms: [string, unknown][] = typeof value === 'object' && value ? Object.entries(value) : [['', value]];
        for (const [form, text] of forms) assert.match(String(text), ARABIC, `${ns}.${key}${form ? `.${form}` : ''}`);
      }
    }
    assert.equal(en.nav.errors, 'Errors');
    assert.match(ar.nav.errors, ARABIC);
    assert.equal(en.errorsPage.deleteTestGroup, 'Delete test group');
    assert.equal(ar.errorsPage.deleteTestGroup, 'حذف مجموعة الاختبار');
  });
});

describe('thumbnails that do not match their video (owner edits them by hand)', () => {
  it('each flagged thumbnail links to its video page, where the upload crops to the shape', () => {
    assert.equal(thumbnailFixHref('0a3a5049-1b2c'), '/videos/0a3a5049-1b2c');
    assert.equal(thumbnailFixHref('a/b c'), '/videos/a%2Fb%20c');
  });

  it('the upload crops only an image of another shape (5% like the API)', () => {
    assert.equal(shapesMatch({ width: 1280, height: 720 }, { width: 1920, height: 1080 }), true);
    assert.equal(shapesMatch({ width: 1280, height: 696 }, { width: 1920, height: 1080 }), true);
    assert.equal(shapesMatch({ width: 640, height: 480 }, { width: 1440, height: 1440 }), false);
    assert.equal(shapesMatch({ width: 1280, height: 720 }, { width: 1080, height: 1920 }), false);
  });

  it('section, hint, crop dialog and refusal are labelled in English and Arabic', () => {
    const keys = [
      ['errorsPage', 'thumbFlaggedTitle'], ['errorsPage', 'thumbFlaggedHint'], ['errorsPage', 'thumbFlaggedEmpty'], ['errorsPage', 'thumbFlaggedCaption'],
      ['videos', 'cropTitle'], ['videos', 'cropHelp'], ['videos', 'cropFrameLabel'], ['videos', 'cropZoom'], ['videos', 'cropUse'], ['videos', 'cropFailed'],
    ] as const;
    for (const [section, key] of keys) {
      const e = (en as unknown as Record<string, Record<string, string>>)[section][key];
      const a = (ar as unknown as Record<string, Record<string, string>>)[section][key];
      assert.ok(e && !ARABIC.test(e), `en ${section}.${key}`);
      assert.ok(a && ARABIC.test(a), `ar ${section}.${key}`);
    }
    assert.match(en.errorsPage.thumbFlaggedHint, /\{when\}/);
    assert.match(ar.errorsPage.thumbFlaggedHint, /\{when\}/);
    for (const m of [en, ar]) {
      assert.match(m.videos.cropHelp, /\{image\}/);
      assert.match(m.videos.cropHelp, /\{video\}/);
      assert.ok(m.content.errors.thumbnail_shape);
    }
    assert.match(en.processing.thumbsIntro, /imported thumbnails are only flagged/);
  });
});

describe('index out of sync (ownership index drift)', () => {
  it('skipped items link to their admin page', () => {
    assert.equal(indexItemHref('video', '0356d681-f59d-4329-8f95-18f8b45fbc91'), '/videos/0356d681-f59d-4329-8f95-18f8b45fbc91');
    assert.equal(indexItemHref('channel', '33e31062-9628-4e41-8b3b-1a5828c041cd'), '/channels/33e31062-9628-4e41-8b3b-1a5828c041cd');
    assert.equal(indexItemHref('profile', 'usr_1/x'), '/users/usr_1%2Fx');
  });

  it('section, columns and Rebuild are labelled in English and Arabic', () => {
    const keys = [
      'indexTitle', 'indexHint', 'indexCaption', 'indexKindVideo', 'indexKindChannel', 'indexKindProfile', 'colIndex', 'colStored', 'colIndexed',
      'colSkipped', 'colUnreadable', 'colExamples', 'rebuild', 'rebuilding', 'rebuildQueued', 'rebuildRunning', 'rebuildFailed', 'rebuildStatus',
    ] as const;
    for (const key of keys) {
      const e = (en.errorsPage as unknown as Record<string, string>)[key];
      const a = (ar.errorsPage as unknown as Record<string, string>)[key];
      assert.ok(e && !ARABIC.test(e), `en errorsPage.${key}`);
      assert.ok(a && ARABIC.test(a), `ar errorsPage.${key}`);
    }
    for (const m of [en, ar]) {
      assert.match(m.errorsPage.indexHint, /\{when\}/);
      assert.match(m.errorsPage.rebuildStatus, /\{status\}/);
    }
  });
});

describe('request origin labels', () => {
  it('every surface and device has a label in both languages', () => {
    for (const s of CLIENT_SURFACES) {
      assert.ok(en.originSurface[s], s);
      assert.ok(ar.originSurface[s], s);
    }
    for (const d of DEVICE_CLASSES) assert.ok(en.originDevice[d] && ar.originDevice[d], d);
  });

  it('sources read as words, search and social engines by name', () => {
    const tEn = createTranslator('en');
    const tAr = createTranslator('ar');
    assert.equal(sourceLabel('search:google', tEn), 'Search (google)');
    assert.equal(sourceLabel('social:x', tAr), 'تواصل اجتماعي (x)');
    assert.equal(sourceLabel('short_link', tEn), 'Short link');
    assert.equal(sourceLabel('weird', tEn), 'weird');
  });

  it('country codes in the page language', () => {
    assert.equal(countryName('EG', 'en'), 'Egypt');
    assert.equal(countryName('EG', 'ar'), 'مصر');
    assert.equal(countryName('other', 'en'), 'other');
  });
});

describe('search index drift, index repairs and maintenance', () => {
  it('repairs link to admin pages where one exists', () => {
    assert.equal(repairHref('video', 'v 1'), '/videos/v%201');
    assert.equal(repairHref('channel', 'ch_1'), '/channels/ch_1');
    assert.equal(repairHref('profile', 'usr_1'), '/users/usr_1');
    assert.equal(repairHref('playlist', 'pl_1'), null);
    assert.equal(repairHref('post', 'p_1'), null);
    assert.equal(repairHref('stream', 's_1'), null);
  });

  it('maintenance progress reads the latest result, else the step params', () => {
    assert.deepEqual(jobProgress({ result: { pages: 3, scanned: 6000 }, params: { pages: 2, scanned: 4000 } }), { pages: 3, scanned: 6000 });
    assert.deepEqual(jobProgress({ result: null, params: { pages: 2, scanned: 4000 } }), { pages: 2, scanned: 4000 });
    assert.deepEqual(jobProgress({ result: null, params: {} }), { pages: 0, scanned: 0 });
  });

  it('sections, columns, reasons and Retry are labelled in English and Arabic', () => {
    const keys = [
      'searchIndexTitle', 'searchIndexHint', 'searchIndexCaption', 'searchKindVideo', 'searchKindChannel', 'searchKindPlaylist', 'searchKindPost',
      'colExpected', 'repairsTitle', 'repairsHint', 'repairsCounts', 'repairsJobStatus', 'repairsCaption', 'colItem', 'colAttempts', 'repairRetry',
      'repairRetryAll', 'repairRetrying', 'repairRetryQueued', 'repairRetryFailed', 'repairReasonOwnershipWrite', 'repairReasonSearchWrite',
      'repairReasonReread', 'repairReasonUnreadable', 'repairReasonRefused', 'repairReasonDeadLetter', 'repairReasonModeration', 'repairReasonOther',
      'maintenanceTitle', 'maintenanceHint', 'maintenanceProgress', 'colStatus', 'colProgress', 'colUpdated',
      'indexKindPlaylist', 'indexKindStream', 'repairReasonViewsSync',
    ] as const;
    for (const key of keys) {
      const e = (en.errorsPage as unknown as Record<string, string>)[key];
      const a = (ar.errorsPage as unknown as Record<string, string>)[key];
      assert.ok(e && !ARABIC.test(e), `en errorsPage.${key}`);
      assert.ok(a && ARABIC.test(a), `ar errorsPage.${key}`);
    }
    for (const m of [en, ar]) {
      assert.match(m.errorsPage.searchIndexHint, /\{when\}/);
      assert.match(m.errorsPage.repairsCounts, /\{pending\}.*\{failed\}/);
      assert.match(m.errorsPage.maintenanceProgress, /\{scanned[,}].*\{pages[,}]|\{pages[,}].*\{scanned[,}]/);
    }
  });
});
