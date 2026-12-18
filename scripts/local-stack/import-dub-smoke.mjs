/**
 * Admin import audio smoke test against a fresh local worker stack
 * (boot.ts --only api-videos,admin-api,auth). Pass a synthetic MP4 original
 * and M4A dub as arguments. Use DUB_LANGUAGE=en-US once regional tags are enabled.
 * The local media fake is represented by a ready R2 record for the uploaded original.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const [originalPath, dubPath] = process.argv.slice(2);
if (!originalPath || !dubPath) throw new Error('Pass a synthetic MP4 original and M4A dub.');
const dubLanguage = process.env.DUB_LANGUAGE ?? 'en';

const auth = 'http://localhost:3301';
const admin = 'http://localhost:3090';
const control = 'http://127.0.0.1:3190';
const email = `dub-smoke-${Date.now()}@e2e.alummahnow.net`;
const password = randomBytes(18).toString('hex') + 'Aa1!';
const client = 'a24e39de-601d-463b-b50d-37a0a94e986b';
const callback = 'http://localhost:3091/api/callback';

async function startSession() {
  const cookies = new Map();
  const verifier = randomBytes(32).toString('base64url');
  const sessionFetch = async (path, fields) => {
    const resp = await fetch(new URL(path, auth), {
      redirect: 'manual',
      headers: { cookie: Array.from(cookies).map(pair => pair.join('=')).join('; '),
        ...(fields ? { 'content-type': 'application/x-www-form-urlencoded', origin: auth, referer: auth + path } : {}) },
      ...(fields ? { method: 'POST', body: new URLSearchParams({ ...fields, 'cf-turnstile-response': 'XXXX.DUMMY.TOKEN.XXXX' }) } : {}),
    });
    for (const header of resp.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const index = pair.indexOf('=');
      if (index > 0) cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return resp;
  };
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({ client_id: client, redirect_uri: callback, response_type: 'code',
    state: 'dub-smoke', code_challenge: challenge, code_challenge_method: 'S256' });
  let resp = await sessionFetch('/authorize?' + params);
  for (let hops = 0; hops < 8 && resp.status >= 300 && resp.status < 400; hops++) resp = await sessionFetch(resp.headers.get('location'));
  assert.equal(resp.status, 200, 'auth sign-in form');
  return { sessionFetch, verifier };
}

const { sessionFetch: register } = await startSession();
await register('/password/register');
const registration = await register('/password/register', { email, password, repeat: password, action: 'register' });
assert.equal(registration.status, 200, 'submit the local registration form');
const codeResponse = await fetch(auth + '/test/email/' + encodeURIComponent(email) + '?consume=1',
  { headers: { 'X-E2E-Secret': 'local-stack-sink-secret' } });
assert.equal(codeResponse.status, 200, 'read local verification code');
const { code } = await codeResponse.json();
assert.ok(code);
const verification = await register('/password/register', { email, code, action: 'verify' });
assert.ok(verification.headers.get('location'), 'registration callback');
const promote = await fetch(auth + '/test/promote/' + encodeURIComponent(email), {
  method: 'POST', headers: { 'X-Test-Secret': 'local-stack-promote-secret', 'X-E2E-Secret': 'local-stack-sink-secret' },
});
assert.equal(promote.status, 200, 'grant local test account admin');
const { sessionFetch: signIn, verifier } = await startSession();
let login = await signIn('/password/authorize', { email, password });
for (let hops = 0; hops < 8; hops++) {
  const destination = login.headers.get('location');
  if (!destination || destination.startsWith(callback)) break;
  login = await signIn(destination);
}
const destination = login.headers.get('location');
assert.ok(destination?.startsWith(callback), 'login callback');
const tokenResponse = await fetch(auth + '/token', {
  method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', code: new URL(destination).searchParams.get('code'), redirect_uri: callback,
    client_id: client, code_verifier: verifier,
  }),
});
assert.equal(tokenResponse.status, 200, 'token exchange');
const { access_token: token } = await tokenResponse.json();

const root = '/api/admin/import';
async function call(method, path, data, expected = 200) {
  const binary = Buffer.isBuffer(data);
  const res = await fetch(admin + root + path, { method, headers: {
    authorization: 'Bearer ' + token, ...(data === undefined ? {} : {
      'content-type': binary ? 'application/octet-stream' : 'application/json',
      ...(binary ? { 'content-length': String(data.length) } : {}),
    }),
  }, body: data === undefined || binary ? data : JSON.stringify(data) });
  const out = await res.json();
  assert.equal(res.status, expected, `${method} ${path}: ${JSON.stringify(out)}`);
  return expected < 300 ? out.result : out;
}

const me = await call('GET', '/me');
assert.match(me.userId, /^usr_[a-z0-9]+$/i);
const { channel } = await call('POST', '/channels', { name: 'Dub integration fixture' }, 201);
const { batch } = await call('POST', '/batches', { channelId: channel.id }, 201);
const original = await readFile(originalPath);
const sha = createHash('sha256').update(original).digest('hex');
const info = { sha256: sha, fileName: 'x.mp4', fileSize: original.length, mimeType: 'video/mp4',
  fingerprint: { hash: sha, size: original.length, lastModified: 1, name: 'x.mp4' }, title: 'Sample lesson', language: 'ar' };
const { item } = await call('POST', `/batches/${batch.id}/items`, info, 201);
const videoId = item.videoId;
assert.ok(videoId);
assert.match(me.userId, /^[a-zA-Z0-9_-]+$/);
const assigned = await fetch(control + '/__stack/d1/al-ummah-now-search', { method: 'POST', body:
  `INSERT OR REPLACE INTO creator_tier_assignments (user_id, tier_id, assigned_at, assigned_by) VALUES ('${me.userId}', 'unlimited', '${new Date().toISOString()}', 'local-smoke')` });
assert.equal(assigned.status, 200, 'assign test owner audio capacity');
const videoUrl = control + '/__stack/r2/videos/' + encodeURIComponent(videoId);
const existing = await (await fetch(videoUrl)).json();
assert.equal(existing.id, videoId);
const seeded = await fetch(videoUrl, { method: 'PUT', body: JSON.stringify({
  ...existing, language: 'ar', duration: 2, uploadStatus: 'ready', r2: {
    status: 'ready', rev: 'dub-smoke', access: 'priv', result: { durationSeconds: 2, rungs: [{ name: '360p' }] },
  },
}) });
assert.ok(seeded.ok, 'seed completed video processing in the real local R2 binding');
await call('POST', `/items/${item.id}/uploaded`, {});
const duplicate = await call('POST', `/batches/${batch.id}/items`, info, 409);
assert.equal(duplicate.code, 'already_imported');

const audio = await readFile(dubPath);
const file = { language: dubLanguage, fileName: 'dub.m4a', bytes: audio.length, sha256: createHash('sha256').update(audio).digest('hex') };
const path = `/items/${duplicate.item.id}/audio-tracks`;
assert.deepEqual(await call('GET', path + '?language=' + encodeURIComponent(dubLanguage)), { ready: true });
assert.equal((await call('GET', path + '?language=ar', undefined, 409)).code, 'dub_matches_original');
const created = await call('POST', path, file);
assert.equal(created.offset, 0);
const upload = `${path}/${created.trackId}/upload?offset=`;
assert.deepEqual(await call('PUT', upload + '0', audio.subarray(0, 1024)), { offset: 1024 });
const resumed = await call('POST', path, file);
assert.deepEqual(resumed, { trackId: created.trackId, offset: 1024 });
assert.deepEqual(await call('PUT', upload + resumed.offset, audio.subarray(resumed.offset)), { offset: audio.length });
assert.deepEqual(await call('POST', `${path}/${created.trackId}/complete`, {}), { status: 'processing' });
const saved = await (await fetch(videoUrl)).json();
assert.deepEqual(saved.audioTracks.map(t => [t.kind, t.language]), [['original', 'ar'], ['dub', dubLanguage]]);
assert.equal(saved.audioTracks[1].id, created.trackId);
console.log('Local worker stack: admin auth, existing-video dedupe, original-language check, resumed R2 audio upload, and processing submission passed.');
