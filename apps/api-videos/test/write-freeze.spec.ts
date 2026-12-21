import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFreezeResponse, WRITE_FREEZE_KEY} from '../src/lib/write-freeze';
import {withErrorReporting} from '@al-ummah/shared-types';
import { brandOf, ownHostsOfEnv } from '@al-ummah/tenancy';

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

test('a write refused by the freeze is not reported as a server error', async () => {
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => { sent.push(String(input)); return new Response(null, {status: 202}); }) as typeof fetch;
  try {
    const env = {ERRORS_INGEST_URL: 'https://admin.example.test/internal/errors', INTERNAL_API_KEY: 'key', ENVIRONMENT: 'qa'};
    const waits: Promise<unknown>[] = [];
    const ctx = {waitUntil: (promise: Promise<unknown>) => { waits.push(promise); }};
    const frozen = withErrorReporting('api-videos', async (request: Request) =>
      (await writeFreezeResponse(request, brandOf(), {get: async () => 'on'})) ?? new Response('ok'), ownHostsOfEnv);
    const response = await frozen(new Request('https://videos.example.test/api/save', {method: 'POST'}), env, ctx);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('X-Error-Ref'), null);
    // The harness does see a plain 503 as an error
    const broken = withErrorReporting('api-videos', async () => new Response('down', {status: 503}), ownHostsOfEnv);
    assert.ok((await broken(new Request('https://videos.example.test/api/save', {method: 'POST'}), env, ctx)).headers.get('X-Error-Ref'));
    await Promise.allSettled(waits);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});
