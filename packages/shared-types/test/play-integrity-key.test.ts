/**
 * The Google service account key Play Integrity uses (Mobile apps): the shape check, sealing (the
 * page sees only the email), the token Test mints with the Play Integrity scope, the order the
 * verifier picks keys in, and the save rule. Google is mocked: no test calls it. Keys are made at
 * test time.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openServiceCredential, sealServiceCredential } from '../src/service-credentials.ts';
import {
  GOOGLE_TOKEN_URL,
  PLAY_INTEGRITY_SCOPE,
  checkPlayIntegrityKey,
  googleTokenCodeForStatus,
  mintGoogleAccessToken,
  parseGoogleServiceAccount,
  resolvePlayIntegrityKey,
} from '../src/play-integrity-key.ts';
import { CI_ANDROID_CERT_PROBLEM, CI_ANDROID_CERT_SHA256, PLAY_INTEGRITY_KEY_PROBLEM_PATH, defaultMobileAppsSettings, mobileAppsSaveSchema } from '../src/mobile-apps.ts';

const BRAND_APPS = { apple: { viewer: 'net.alummahnow.viewer', viewerClip: 'net.alummahnow.viewer.clip', viewerMac: 'net.alummahnow.viewer.mac', studio: 'net.alummahnow.studio', studioMac: 'net.alummahnow.studio.mac' }, android: { viewer: 'net.alummahnow.app', studio: 'net.alummahnow.studio' } };

const MASTER = 'internal-api-key-for-tests-0123456789';
const EMAIL = 'integrity@project-1.iam.gserviceaccount.com';

async function serviceAccountJson(clientEmail = EMAIL): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const body = Buffer.from(pkcs8).toString('base64').replace(/(.{64})/g, '$1\n');
  return JSON.stringify({ type: 'service_account', project_id: 'project-1', private_key_id: 'abc123', private_key: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`, client_email: clientEmail }, null, 2); // secret-scan:allow (a key generated at test time)
}

/** SEARCH_DB with service_credentials (api-videos migrations/search 0169, 0170). */
function searchDb() {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0169_service_credentials.sql', '0170_service_credentials_play_integrity.sql']) {
    db.exec(readFileSync(join(import.meta.dirname, '..', '..', '..', 'apps', 'api-videos', 'migrations', 'search', file), 'utf8'));
  }
  const st = (sql: string, args: unknown[] = []) => ({
    bind: (...n: unknown[]) => st(sql, n),
    first: async <T>() => (db.prepare(sql).all(...(args as never[]))[0] as T) ?? null,
    run: async () => db.prepare(sql).run(...(args as never[])),
  });
  return { raw: db, d1: { prepare: (sql: string) => st(sql) } as never };
}

describe('checkPlayIntegrityKey', () => {
  it('accepts the JSON key Google Cloud downloads, and names what is wrong with anything else', async () => {
    const json = await serviceAccountJson();
    assert.equal(checkPlayIntegrityKey(json), null);
    assert.equal(checkPlayIntegrityKey(''), 'empty');
    assert.equal(checkPlayIntegrityKey(42), 'empty');
    assert.equal(checkPlayIntegrityKey('x'.repeat(16_001)), 'too_long');
    assert.equal(checkPlayIntegrityKey('not json'), 'not_json');
    assert.equal(checkPlayIntegrityKey('[1]'), 'not_json');
    const o = JSON.parse(json);
    assert.equal(checkPlayIntegrityKey(JSON.stringify({ ...o, type: 'authorized_user' })), 'not_service_account');
    assert.equal(checkPlayIntegrityKey(JSON.stringify({ ...o, client_email: 'nobody' })), 'no_client_email');
    assert.equal(checkPlayIntegrityKey(JSON.stringify({ ...o, private_key: 'secret' })), 'no_private_key');
    assert.deepEqual(Object.keys(parseGoogleServiceAccount(json) ?? {}), ['client_email', 'private_key']);
  });
});

describe('sealing the key', () => {
  it('seals the whole JSON, shows no last four characters, and opens only for its own purpose', async () => {
    const json = await serviceAccountJson();
    const sealed = await sealServiceCredential('play_integrity', json, MASTER);
    assert.equal(sealed.last4, '');
    assert.ok(!sealed.ciphertext.includes('PRIVATE KEY'));
    assert.equal(await openServiceCredential({ provider: 'play_integrity', ...sealed }, MASTER), json.trim());
    // A row moved to the DeepL key does not open
    assert.equal(await openServiceCredential({ provider: 'deepl', ...sealed }, MASTER), null);
    assert.equal(await openServiceCredential({ provider: 'play_integrity', ...sealed }, 'another-internal-api-key-0000'), null);
  });
});

describe('mintGoogleAccessToken (Test)', () => {
  it('signs a JWT for the service account with the Play Integrity scope and returns the token', async () => {
    const account = parseGoogleServiceAccount(await serviceAccountJson())!;
    let seen: { iss: string; scope: string; aud: string; grant: string | null } | null = null;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      assert.equal(url, GOOGLE_TOKEN_URL);
      assert.equal(init?.method, 'POST');
      const form = new URLSearchParams(String(init?.body));
      const claims = JSON.parse(Buffer.from(form.get('assertion')!.split('.')[1]!, 'base64url').toString());
      seen = { iss: claims.iss, scope: claims.scope, aud: claims.aud, grant: form.get('grant_type') };
      return new Response(JSON.stringify({ access_token: 'g-token', expires_in: 3599 }));
    }) as typeof fetch;
    const out = await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, fetchImpl, 1_000_000);
    assert.deepEqual(out, { ok: true, token: 'g-token', expiresAt: 1_000_000 + 3_599_000 });
    assert.deepEqual(seen, { iss: EMAIL, scope: 'https://www.googleapis.com/auth/playintegrity', aud: GOOGLE_TOKEN_URL, grant: 'urn:ietf:params:oauth:grant-type:jwt-bearer' });
  });

  it('gives a clear reason when Google refuses, is busy, is down or cannot be reached, or the private key is damaged', async () => {
    const account = parseGoogleServiceAccount(await serviceAccountJson())!;
    const answering = (status: number) => (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status })) as unknown as typeof fetch;
    assert.deepEqual(await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, answering(400)), { ok: false, code: 'refused', status: 400 });
    assert.deepEqual(await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, answering(401)), { ok: false, code: 'refused', status: 401 });
    assert.deepEqual(await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, answering(429)), { ok: false, code: 'rate_limited', status: 429 });
    assert.deepEqual(await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, answering(503)), { ok: false, code: 'unavailable', status: 503 });
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    assert.deepEqual(await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, down), { ok: false, code: 'unreachable', status: 0 });
    const never = (async () => assert.fail('a damaged key is never sent')) as unknown as typeof fetch;
    const damaged = { ...account, private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----' }; // secret-scan:allow (a deliberately broken key)
    assert.deepEqual(await mintGoogleAccessToken(damaged, PLAY_INTEGRITY_SCOPE, never), { ok: false, code: 'bad_private_key', status: 0 });
    assert.equal(googleTokenCodeForStatus(403), 'refused');
  });
});

describe('resolvePlayIntegrityKey (the verifier’s key)', () => {
  it('uses the key set on Mobile apps first, then the worker secret, else none', async () => {
    const { d1 } = searchDb();
    const secret = await serviceAccountJson('from-secret@project-1.iam.gserviceaccount.com');
    assert.equal(await resolvePlayIntegrityKey({ SEARCH_DB: d1, INTERNAL_API_KEY: MASTER }), null);
    assert.deepEqual(await resolvePlayIntegrityKey({ SEARCH_DB: d1, INTERNAL_API_KEY: MASTER, PLAY_INTEGRITY_SERVICE_ACCOUNT: { get: async () => secret } }), { json: secret, source: 'binding' });

    const admin = await serviceAccountJson();
    const sealed = await sealServiceCredential('play_integrity', admin, MASTER);
    await (d1 as { prepare(sql: string): { bind(...a: unknown[]): { run(): Promise<unknown> } } })
      .prepare("INSERT INTO service_credentials (provider, ciphertext, iv, key_id, last4, label, updated_by, updated_at) VALUES ('play_integrity', ?, ?, ?, ?, ?, 'super-1', '2026-12-18T00:00:00Z')")
      .bind(sealed.ciphertext, sealed.iv, sealed.key_id, sealed.last4, EMAIL)
      .run();
    assert.deepEqual(await resolvePlayIntegrityKey({ SEARCH_DB: d1, INTERNAL_API_KEY: MASTER, PLAY_INTEGRITY_SERVICE_ACCOUNT: secret }), { json: admin.trim(), source: 'admin' });
    // A stored key that no longer opens falls back to the secret
    assert.deepEqual(await resolvePlayIntegrityKey({ SEARCH_DB: d1, INTERNAL_API_KEY: 'rotated-internal-api-key-0000', PLAY_INTEGRITY_SERVICE_ACCOUNT: secret }), { json: secret, source: 'binding' });
    // No SEARCH_DB (or a database without the table): the secret, as before
    assert.deepEqual(await resolvePlayIntegrityKey({ PLAY_INTEGRITY_SERVICE_ACCOUNT: secret }), { json: secret, source: 'binding' });
  });
});

describe('mobileAppsSaveSchema', () => {
  const on = (cloudProjectNumber: string) => {
    const s = defaultMobileAppsSettings('qa', BRAND_APPS);
    s.android.playIntegrity = { enabled: true, cloudProjectNumber };
    return s;
  };
  const paths = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) => (r.error?.issues ?? []).map((i) => i.path.join('.'));

  it('Play Integrity may be on only with the key and the Cloud project number', () => {
    assert.deepEqual(paths(mobileAppsSaveSchema({ playIntegrityKey: false, environment: 'qa' }).safeParse(on('123456789012'))), [PLAY_INTEGRITY_KEY_PROBLEM_PATH]);
    assert.deepEqual(paths(mobileAppsSaveSchema({ playIntegrityKey: true, environment: 'qa' }).safeParse(on(''))), ['android.playIntegrity.enabled']);
    assert.deepEqual(paths(mobileAppsSaveSchema({ playIntegrityKey: false, environment: 'qa' }).safeParse(on(''))), ['android.playIntegrity.enabled', PLAY_INTEGRITY_KEY_PROBLEM_PATH]);
    assert.equal(mobileAppsSaveSchema({ playIntegrityKey: true, environment: 'qa' }).safeParse(on('123456789012')).success, true);
  });

  it('off needs neither', () => {
    assert.equal(mobileAppsSaveSchema({ playIntegrityKey: false, environment: 'qa' }).safeParse(defaultMobileAppsSettings('qa', BRAND_APPS)).success, true);
  });

  it('production refuses the CI signing certificate in any spelling, other environments take it', () => {
    const s = defaultMobileAppsSettings('production', BRAND_APPS);
    for (const spelling of [CI_ANDROID_CERT_SHA256, CI_ANDROID_CERT_SHA256.replaceAll(':', '').toLowerCase()]) {
      s.android.apps[0].sha256Fingerprints = ['aa'.repeat(32), spelling];
      const refused = mobileAppsSaveSchema({ playIntegrityKey: false, environment: 'production' }).safeParse(s);
      assert.deepEqual(paths(refused), ['android.apps.0.sha256Fingerprints.1']);
      assert.equal(refused.error?.issues[0].message, CI_ANDROID_CERT_PROBLEM);
      for (const environment of ['stage', 'qa', 'local'] as const) assert.equal(mobileAppsSaveSchema({ playIntegrityKey: false, environment }).safeParse(s).success, true, environment);
    }
    s.android.apps[0].sha256Fingerprints = ['aa'.repeat(32)];
    assert.equal(mobileAppsSaveSchema({ playIntegrityKey: false, environment: 'production' }).safeParse(s).success, true);
  });
});
