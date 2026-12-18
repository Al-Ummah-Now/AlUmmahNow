/**
 * The Google service account key Play Integrity uses (videos admin → Mobile apps → Android), set by
 * a super admin and sealed in the same store as the DeepL key (service-credentials.ts, SEARCH_DB
 * `service_credentials`, provider 'play_integrity').
 *
 * - admin-api seals the whole JSON key under INTERNAL_API_KEY and stores it; api-videos opens it in
 *   memory to decode the apps' integrity tokens (lib/attestation/android.ts).
 * - The page sees only the service account's email (the key's own public name), who set it and
 *   when, and the last test. Never the private key, never the JSON.
 * - Test mints a Google OAuth token from the key with the Play Integrity scope: it reads nothing
 *   and changes nothing at Google. It proves Google accepts the key, not that the Play Console link
 *   is in place (an app's first token does that).
 * - The older way, a PLAY_INTEGRITY_SERVICE_ACCOUNT worker secret on api-videos, still works: the
 *   key set here is used first, then that secret.
 *
 * Value imports are relative `.ts` files only, so `node --experimental-strip-types` tests load it.
 */
import type { D1Database } from './d1';
import { openServiceCredential, readSecretBinding, serviceCredentialRow } from './service-credentials.ts';

export const PLAY_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** A Google service account JSON key is about 2.3 KB; anything past this is not one. */
export const PLAY_INTEGRITY_KEY_MAX_LENGTH = 16_000;

/** The parts of a service account key the server uses. */
export interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
}

export type PlayIntegrityKeyProblem = 'empty' | 'too_long' | 'not_json' | 'not_service_account' | 'no_client_email' | 'no_private_key';

const SERVICE_ACCOUNT_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Shape check before saving: the JSON key Google Cloud downloads (Service accounts → Keys → Add key
 * → JSON). Returns the problem, or null. The value is never echoed.
 */
export function checkPlayIntegrityKey(value: unknown): PlayIntegrityKeyProblem | null {
  if (typeof value !== 'string' || !value.trim()) return 'empty';
  if (value.length > PLAY_INTEGRITY_KEY_MAX_LENGTH) return 'too_long';
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return 'not_json';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'not_json';
  const o = parsed as Record<string, unknown>;
  if (o.type !== undefined && o.type !== 'service_account') return 'not_service_account';
  if (typeof o.client_email !== 'string' || !SERVICE_ACCOUNT_EMAIL.test(o.client_email)) return 'no_client_email';
  if (typeof o.private_key !== 'string' || !/-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----/.test(o.private_key)) return 'no_private_key'; // secret-scan:allow (the PEM marker a key must have, not a key)
  return null;
}

/** The service account in a JSON key, or null when it is not one. */
export function parseGoogleServiceAccount(json: string | null | undefined): GoogleServiceAccount | null {
  if (!json || checkPlayIntegrityKey(json) !== null) return null;
  const o = JSON.parse(json) as { client_email: string; private_key: string };
  return { client_email: o.client_email.trim(), private_key: o.private_key };
}

/** What a test of the key found. */
export type PlayIntegrityTestCode = 'ok' | 'bad_private_key' | 'refused' | 'rate_limited' | 'unavailable' | 'unreachable' | 'unreadable';

export type GoogleTokenResult =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; code: Exclude<PlayIntegrityTestCode, 'ok'>; status: number };

/** Google's token endpoint status → our code (400 invalid_grant / 401 invalid_client: the key was refused). */
export function googleTokenCodeForStatus(status: number): Exclude<PlayIntegrityTestCode, 'ok' | 'bad_private_key' | 'unreachable' | 'unreadable'> {
  if (status === 400 || status === 401 || status === 403) return 'refused';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function importPrivateKey(pem: string): Promise<CryptoKey | null> {
  try {
    const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
    const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
    return await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  } catch {
    return null;
  }
}

/**
 * Mints a Google OAuth access token for the service account (the JWT bearer grant). The token is
 * returned to the caller only; it is never logged or stored here.
 */
export async function mintGoogleAccessToken(
  account: GoogleServiceAccount,
  scope: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
  timeoutMs = 10_000,
): Promise<GoogleTokenResult> {
  const key = await importPrivateKey(account.private_key);
  if (!key) return { ok: false, code: 'bad_private_key', status: 0 };
  const iat = Math.floor(now / 1000);
  const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: account.client_email, scope, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 })}`;
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  let response: Response;
  try {
    response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(signature)}` }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, code: 'unreachable', status: 0 };
  }
  if (!response.ok) return { ok: false, code: googleTokenCodeForStatus(response.status), status: response.status };
  const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || !body.access_token) return { ok: false, code: 'unavailable', status: response.status };
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
  return { ok: true, token: body.access_token, expiresAt: now + expiresIn * 1000 };
}

/** The last test of the stored key. */
export interface PlayIntegrityTestView {
  ok: boolean;
  code: PlayIntegrityTestCode;
  at: string;
}

export type PlayIntegrityKeySource = 'admin' | 'binding';

/** What the admin sees about the key (never the key). */
export interface PlayIntegrityKeyView {
  set: boolean;
  /** The service account's email (its public name), from the key */
  clientEmail: string | null;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
  test: PlayIntegrityTestView | null;
  /** The stored key no longer opens (INTERNAL_API_KEY rotated): it has to be set again. */
  unreadable?: boolean;
  /** Which key Play Integrity uses now: the one set here, else a PLAY_INTEGRITY_SERVICE_ACCOUNT worker secret, else none. */
  source: PlayIntegrityKeySource | null;
}

type SecretBinding = string | { get(): Promise<string> } | { text(): Promise<string> } | null | undefined;

/**
 * The key Play Integrity uses: the one a super admin set (SEARCH_DB service_credentials), else a
 * bound PLAY_INTEGRITY_SERVICE_ACCOUNT secret, else none. Opened in memory per call; never logged.
 */
export async function resolvePlayIntegrityKey(env: {
  SEARCH_DB?: D1Database;
  INTERNAL_API_KEY?: SecretBinding;
  PLAY_INTEGRITY_SERVICE_ACCOUNT?: SecretBinding;
}): Promise<{ json: string; source: PlayIntegrityKeySource } | null> {
  const row = await serviceCredentialRow(env.SEARCH_DB, 'play_integrity').catch(() => null);
  if (row) {
    const json = await openServiceCredential(row, await readSecretBinding(env.INTERNAL_API_KEY));
    if (json && parseGoogleServiceAccount(json)) return { json, source: 'admin' };
  }
  const bound = (await readSecretBinding(env.PLAY_INTEGRITY_SERVICE_ACCOUNT)).trim();
  // The secret is passed on as it is: the verifier has always been the judge of it
  return bound ? { json: bound, source: 'binding' } : null;
}
