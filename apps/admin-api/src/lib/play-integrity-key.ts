/**
 * The Google service account key Play Integrity uses (videos admin → Mobile apps → Android), set by
 * a super admin.
 *
 * Built like the DeepL key (lib/deepl-key.ts): the JSON key is sealed with packages/shared-types
 * service-credentials.ts and stored in SEARCH_DB service_credentials (provider 'play_integrity'),
 * where api-videos opens it in memory to decode the apps' integrity tokens. admin-api opens it only
 * to test it: Test mints a Google OAuth token with the Play Integrity scope, which reads and changes
 * nothing. Nothing here returns, logs or audits the key: only the service account's email, who set
 * it and when, and the last test.
 */
import {
  PLAY_INTEGRITY_SCOPE,
  mintGoogleAccessToken,
  openServiceCredential,
  parseGoogleServiceAccount,
  readSecretBinding,
  sealServiceCredential,
  serviceCredentialRow,
  type PlayIntegrityKeySource,
  type PlayIntegrityKeyView,
  type PlayIntegrityTestCode,
  type ServiceCredentialRow,
} from '@al-ummah/shared-types';
import { logger } from './logger';
import type { D1Database } from './types';

type SecretBinding = string | { get(): Promise<string> } | undefined;

export interface PlayIntegrityKeyEnv {
  SEARCH_DB?: D1Database;
  INTERNAL_API_KEY?: SecretBinding;
}

export interface Actor {
  id: string;
  name: string | null;
}

export interface PlayIntegrityTestResult {
  ok: boolean;
  code: PlayIntegrityTestCode;
  /** HTTP status Google's token endpoint answered (0 when it was not reached) */
  status: number;
}

export class PlayIntegrityKeyUnavailable extends Error {}

function db(env: PlayIntegrityKeyEnv): D1Database {
  if (!env.SEARCH_DB) throw new PlayIntegrityKeyUnavailable('SEARCH_DB is not bound');
  return env.SEARCH_DB;
}

function testOf(row: ServiceCredentialRow): PlayIntegrityKeyView['test'] {
  if (!row.test_at || !row.test_code) return null;
  return { ok: row.test_ok === 1, code: row.test_code as PlayIntegrityTestCode, at: row.test_at };
}

/**
 * What the page shows (never the key). `bound`: api-videos reports a PLAY_INTEGRITY_SERVICE_ACCOUNT
 * worker secret (the older way, still the fallback); admin-api itself does not bind it.
 */
export async function playIntegrityKeyView(env: PlayIntegrityKeyEnv, bound = false): Promise<PlayIntegrityKeyView> {
  const row = await serviceCredentialRow(env.SEARCH_DB, 'play_integrity');
  if (!row) return { set: false, clientEmail: null, updatedBy: null, updatedByName: null, updatedAt: null, test: null, source: bound ? 'binding' : null };
  const json = await openServiceCredential(row, await readSecretBinding(env.INTERNAL_API_KEY));
  const unreadable = json === null || parseGoogleServiceAccount(json) === null;
  const source: PlayIntegrityKeySource | null = unreadable ? (bound ? 'binding' : null) : 'admin';
  return {
    set: true,
    clientEmail: row.label ?? null,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by_name,
    updatedAt: row.updated_at,
    test: testOf(row),
    source,
    ...(unreadable ? { unreadable: true } : {}),
  };
}

/** Whether Play Integrity has a key it can use now: the one set here, or the worker secret on api-videos. */
export function playIntegrityKeyUsable(view: PlayIntegrityKeyView): boolean {
  return view.source !== null;
}

async function storeTest(env: PlayIntegrityKeyEnv, result: PlayIntegrityTestResult, now: Date): Promise<void> {
  await db(env)
    .prepare("UPDATE service_credentials SET test_ok = ?, test_code = ?, test_detail = ?, test_at = ? WHERE provider = 'play_integrity'")
    .bind(result.ok ? 1 : 0, result.code, JSON.stringify({ status: result.status }), now.toISOString())
    .run();
}

/** Mints a token with the Play Integrity scope; the token itself is dropped at once. */
export async function testServiceAccountJson(json: string, fetchImpl: typeof fetch = fetch, now = new Date()): Promise<PlayIntegrityTestResult> {
  const account = parseGoogleServiceAccount(json);
  if (!account) return { ok: false, code: 'unreadable', status: 0 };
  const minted = await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, fetchImpl, now.getTime());
  // Not narrowed by `ok` here (admin-api has no strictNullChecks)
  if (!('code' in minted)) return { ok: true, code: 'ok', status: 200 };
  return { ok: false, code: minted.code, status: minted.status };
}

/** Seals and stores the key (replacing any), then tests it. The caller audits (the email only). */
export async function savePlayIntegrityKey(
  env: PlayIntegrityKeyEnv,
  json: string,
  actor: Actor,
  fetchImpl: typeof fetch = fetch,
  now = new Date(),
): Promise<{ view: PlayIntegrityKeyView; test: PlayIntegrityTestResult; replaced: boolean; clientEmail: string }> {
  const account = parseGoogleServiceAccount(json);
  if (!account) throw new PlayIntegrityKeyUnavailable('Not a service account key');
  const before = await serviceCredentialRow(db(env), 'play_integrity');
  const sealed = await sealServiceCredential('play_integrity', json, await readSecretBinding(env.INTERNAL_API_KEY));
  await db(env)
    .prepare(
      `INSERT INTO service_credentials (provider, ciphertext, iv, key_id, last4, plan, label, updated_by, updated_by_name, updated_at, test_ok, test_code, test_detail, test_at)
       VALUES ('play_integrity', ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
       ON CONFLICT (provider) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, key_id = excluded.key_id, last4 = excluded.last4, plan = NULL, label = excluded.label,
         updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = excluded.updated_at,
         test_ok = NULL, test_code = NULL, test_detail = NULL, test_at = NULL`,
    )
    .bind(sealed.ciphertext, sealed.iv, sealed.key_id, sealed.last4, account.client_email, actor.id, actor.name, now.toISOString())
    .run();
  const test = await testServiceAccountJson(json, fetchImpl, now);
  await storeTest(env, test, now);
  logger.info('[MobileApps] Play Integrity key set', { actorId: actor.id, test: test.code, replaced: !!before });
  return { view: await playIntegrityKeyView(env), test, replaced: !!before, clientEmail: account.client_email };
}

/** Tests the stored key again. null when none is set. */
export async function testPlayIntegrityKey(
  env: PlayIntegrityKeyEnv,
  actor: Actor,
  fetchImpl: typeof fetch = fetch,
  now = new Date(),
): Promise<{ view: PlayIntegrityKeyView; test: PlayIntegrityTestResult; clientEmail: string | null } | null> {
  const row = await serviceCredentialRow(db(env), 'play_integrity');
  if (!row) return null;
  const json = await openServiceCredential(row, await readSecretBinding(env.INTERNAL_API_KEY));
  const test: PlayIntegrityTestResult = json === null ? { ok: false, code: 'unreadable', status: 0 } : await testServiceAccountJson(json, fetchImpl, now);
  await storeTest(env, test, now);
  logger.info('[MobileApps] Play Integrity key tested', { actorId: actor.id, test: test.code });
  return { view: await playIntegrityKeyView(env), test, clientEmail: row.label ?? null };
}

/** Removes the key; Play Integrity falls back to a PLAY_INTEGRITY_SERVICE_ACCOUNT worker secret, if one is bound. */
export async function removePlayIntegrityKey(env: PlayIntegrityKeyEnv, actor: Actor): Promise<{ removed: boolean; clientEmail: string | null }> {
  const row = await serviceCredentialRow(db(env), 'play_integrity');
  if (!row) return { removed: false, clientEmail: null };
  await db(env).prepare("DELETE FROM service_credentials WHERE provider = 'play_integrity'").run();
  logger.info('[MobileApps] Play Integrity key removed', { actorId: actor.id });
  return { removed: true, clientEmail: row.label ?? null };
}
