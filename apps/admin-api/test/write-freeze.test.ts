import {test} from 'node:test';
import assert from 'node:assert/strict';
import {errorIngestSealed, writeFreezeResponse, WRITE_FREEZE_KEY} from '../src/lib/write-freeze';
import { brandOf } from '@al-ummah/tenancy';

test('write freeze blocks writes, preserves reads and exposes the bilingual message', async () => {
  const active = {get: async (key: string) => {
    assert.equal(key, WRITE_FREEZE_KEY);
    return 'on';
  }};
  const url = 'https://example.test';
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await writeFreezeResponse(new Request(url + '/api/save', {method}), brandOf(), active);
    assert.equal(response?.status, 503);
    assert.equal(response?.headers.get('Retry-After'), '120');
    const {message, messages} = await response!.json() as {message: string; messages: {en: string; ar: string}};
    assert.equal(message, messages.en);
    assert.match(messages.en, /maintenance/);
    assert.match(messages.ar, /صيانة/);
  }
  assert.equal(await writeFreezeResponse(new Request(url + '/api/read'), brandOf(), active), undefined);
  const probe = await writeFreezeResponse(new Request(url + '/public/maintenance'), brandOf(), active);
  assert.equal((await probe!.json() as {active: boolean}).active, true);
  assert.equal(await writeFreezeResponse(new Request(url + '/api/save', {method: 'POST'}), brandOf(), {get: async () => 'off'}), undefined);
});

test('write freeze blocks audited reads that would write to Reports D1', async () => {
  const active = {get: async () => 'on'};
  const url = 'https://example.test/api/csam';
  for (const path of ['/email-check', '/case-id-123', '/case-id-123/files/object-id', '/report-evidence/video/media-id']) {
    assert.equal((await writeFreezeResponse(new Request(url + path), brandOf(), active))?.status, 503);
  }
  for (const path of ['/', '/settings', '/log', '/case-id-123/log']) {
    assert.equal(await writeFreezeResponse(new Request(url + path), brandOf(), active), undefined);
  }
});

test('the maintenance answer is an expected 503, not an error group', async () => {
  const response = await writeFreezeResponse(new Request('https://example.test/api/save', {method: 'POST'}), brandOf(), {get: async () => 'on'});
  assert.equal(response?.headers.get('X-Error-Expected'), 'maintenance');
});

test('error ingest stays open while frozen and closes once the freeze seals it', async () => {
  assert.equal(await errorIngestSealed({get: async () => 'on'}), false);
  assert.equal(await errorIngestSealed({get: async () => 'off'}), false);
  assert.equal(await errorIngestSealed({get: async () => null}), false);
  assert.equal(await errorIngestSealed({get: async () => { throw new Error('kv down'); }}), false);
  assert.equal(await errorIngestSealed(undefined), false);
  assert.equal(await errorIngestSealed({get: async () => 'sealed'}), true);
  // Sealed is still a freeze for every write
  assert.equal((await writeFreezeResponse(new Request('https://example.test/api/save', {method: 'POST'}), brandOf(), {get: async () => 'sealed'}))?.status, 503);
});
