/**
 * Play Integrity verification (standard requests, https://developer.android.com/google/play/integrity/standard).
 *
 * The app asks Play for a token with requestHash = lowercase hex SHA-256 of the UTF-8 challenge it
 * got from us (NAT-REL contract). We decode it with Google (`decodeIntegrityToken`), signed in as
 * the owner's Google Cloud service account (the JSON key a super admin sets on Mobile apps, else the
 * older PLAY_INTEGRITY_SERVICE_ACCOUNT worker secret; service.ts picks it; none → Play Integrity
 * answers `not_configured`), and accept it when:
 *   - it was made for this package and this challenge, in the last 10 minutes,
 *   - Play recognises the app (installed from Play, our signing key),
 *   - the device meets device integrity.
 */
import { PLAY_INTEGRITY_SCOPE, mintGoogleAccessToken, perTenant } from '@al-ummah/shared-types';
import { hex, sha256 } from './encoding';

export type AndroidFailure =
  | 'not_configured'
  | 'google_unavailable'
  | 'bad_token'
  | 'wrong_package'
  | 'bad_request_hash'
  | 'stale'
  | 'unrecognized_app'
  | 'device_integrity';

const MAX_AGE_MS = 10 * 60_000;

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const accessToken = perTenant<{ email: string; token: string; expiresAt: number } | null>(() => null);

/** Forget the cached Google access token (tests). */
export function resetPlayIntegrityToken(): void {
  accessToken.value = null;
}

export function parseServiceAccount(json: string | undefined): ServiceAccount | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<ServiceAccount>;
    if (typeof parsed.client_email !== 'string' || typeof parsed.private_key !== 'string' || !parsed.private_key.includes('PRIVATE KEY')) return null;
    return { client_email: parsed.client_email, private_key: parsed.private_key };
  } catch {
    return null;
  }
}

/** A Google access token for the account, minted once and kept until a minute before it expires. */
async function googleAccessToken(account: ServiceAccount, fetcher: Fetch, now: number): Promise<string | null> {
  if (accessToken.value && accessToken.value.email === account.client_email && accessToken.value.expiresAt - 60_000 > now) return accessToken.value.token;
  const minted = await mintGoogleAccessToken(account, PLAY_INTEGRITY_SCOPE, fetcher as typeof fetch, now);
  if (!minted.ok) return null;
  accessToken.value = { email: account.client_email, token: minted.token, expiresAt: minted.expiresAt };
  return minted.token;
}

interface IntegrityPayload {
  requestDetails?: { requestPackageName?: string; requestHash?: string; timestampMillis?: string | number };
  appIntegrity?: { appRecognitionVerdict?: string; packageName?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

export interface PlayIntegrityInput {
  token: string;
  challenge: string;
  packageName: string;
  serviceAccountJson: string | undefined;
  fetcher?: Fetch;
  now?: number;
}

export async function verifyPlayIntegrity(input: PlayIntegrityInput): Promise<{ ok: true } | { ok: false; reason: AndroidFailure }> {
  const account = parseServiceAccount(input.serviceAccountJson);
  if (!account) return { ok: false, reason: 'not_configured' };
  const fetcher = input.fetcher ?? fetch;
  const now = input.now ?? Date.now();
  let payload: IntegrityPayload | undefined;
  try {
    const token = await googleAccessToken(account, fetcher, now);
    if (!token) return { ok: false, reason: 'google_unavailable' };
    const response = await fetcher(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(input.packageName)}:decodeIntegrityToken`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ integrity_token: input.token }),
    });
    if (response.status === 400) return { ok: false, reason: 'bad_token' };
    if (!response.ok) return { ok: false, reason: 'google_unavailable' };
    payload = ((await response.json()) as { tokenPayloadExternal?: IntegrityPayload }).tokenPayloadExternal;
  } catch {
    return { ok: false, reason: 'google_unavailable' };
  }
  if (!payload) return { ok: false, reason: 'bad_token' };
  const details = payload.requestDetails ?? {};
  if (details.requestPackageName !== input.packageName) return { ok: false, reason: 'wrong_package' };
  if (details.requestHash !== hex(await sha256(input.challenge))) return { ok: false, reason: 'bad_request_hash' };
  const at = Number(details.timestampMillis);
  if (!Number.isFinite(at) || Math.abs(now - at) > MAX_AGE_MS) return { ok: false, reason: 'stale' };
  if (payload.appIntegrity?.appRecognitionVerdict !== 'PLAY_RECOGNIZED' || payload.appIntegrity.packageName !== input.packageName) {
    return { ok: false, reason: 'unrecognized_app' };
  }
  const device = payload.deviceIntegrity?.deviceRecognitionVerdict ?? [];
  if (!device.includes('MEETS_DEVICE_INTEGRITY') && !device.includes('MEETS_STRONG_INTEGRITY')) return { ok: false, reason: 'device_integrity' };
  return { ok: true };
}
