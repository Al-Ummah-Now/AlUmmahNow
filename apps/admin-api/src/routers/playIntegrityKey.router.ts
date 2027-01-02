/**
 * The Google service account key Play Integrity uses (videos admin → Mobile apps → Android), at
 * /api/site-settings/mobile-apps/play-integrity-key. Every admin role reads its state; super admins
 * set, test and remove it. Write-only: the key is sealed into SEARCH_DB service_credentials
 * (lib/play-integrity-key.ts) and never returned; the page sees the service account's email, who set
 * it and when, and the last test. Every change is audited under mobile-apps/play-integrity-key with
 * the email only. Setting and removing it ask for a step-up (middleware/step-up-routes.ts).
 */
import { Hono, type Context } from 'hono';
import { checkPlayIntegrityKey, isSuperAdmin, type PlayIntegrityKeyProblem } from '@al-ummah/shared-types';
import { apiError } from '../lib/api-error';
import { logger } from '../lib/logger';
import { writeAudit } from '../lib/content/audit';
import { callVideos, type VideosClientEnv } from '../lib/content/videosClient';
import { mobileAppsEnvironment, readMobileApps } from '../lib/mobileApps';
import { playIntegrityKeyView, removePlayIntegrityKey, savePlayIntegrityKey, testPlayIntegrityKey } from '../lib/play-integrity-key';
import type { AdminBindings, AuthContext } from '../base/types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { settleAudit } from '../lib/audit/settle';

type Env = { Bindings: AdminBindings & VideosClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();

const auth = (c: C) => c.get('auth');
const actorOf = (c: C) => auth(c)?.userId ?? 'unknown';
const ok = (c: C, result: unknown) => c.json({ success: true, result });
const actor = (c: C) => {
  const p = (auth(c)?.payload ?? {}) as Record<string, unknown> & { properties?: { name?: unknown } };
  const name = [p.name, p.display_name, p.displayName, p.properties?.name].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  return { id: actorOf(c), name: name?.trim().slice(0, 120) ?? auth(c)?.email ?? null };
};

const AUDIT = { kind: 'mobile-apps', id: 'play-integrity-key' } as const;

const KEY_ERRORS: Record<PlayIntegrityKeyProblem, string> = {
  empty: 'Paste the JSON key or choose its file',
  too_long: 'That is too long for a service account key',
  not_json: 'That is not a JSON key file',
  not_service_account: 'That JSON key is not for a service account',
  no_client_email: 'That JSON key has no service account email',
  no_private_key: 'That JSON key has no private key',
};

/**
 * Whether api-videos has a PLAY_INTEGRITY_SERVICE_ACCOUNT worker secret (the older way). null when
 * it could not be asked: the page then shows only the key set here.
 */
export async function playIntegrityBound(env: Env['Bindings'], actorId?: string): Promise<boolean | null> {
  try {
    const out = await callVideos<{ bound: boolean }>(env, '/attestation/play-integrity-key', { actorId });
    return out.bound === true;
  } catch (error) {
    logger.warn('[MobileApps] Could not ask the videos API about its Play Integrity secret', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

const unavailable = (c: C) => apiError(c, 503, 'not_configured', { error: 'The key cannot be stored here (SEARCH_DB is not bound)' });
const forbidden = (c: C) => {
  logger.warn('[MobileApps] Play Integrity key change refused (super admins only)', { userId: actorOf(c) });
  return apiError(c, 403, 'forbidden', { error: 'Super admin role required' });
};

app.get('/', async (c) => {
  if (!c.env.SEARCH_DB) return unavailable(c);
  const bound = await playIntegrityBound(c.env, actorOf(c));
  return ok(c, { playIntegrityKey: await playIntegrityKeyView(c.env, bound === true) });
});

app.put('/', async (c) => {
  if (!isSuperAdmin(auth(c)?.roles)) return forbidden(c);
  if (!c.env.SEARCH_DB) return unavailable(c);
  const value = ((await c.req.json().catch(() => ({}))) as { value?: unknown }).value;
  const problem = checkPlayIntegrityKey(value);
  if (problem) return apiError(c, 400, 'invalid_key', { reason: problem, error: KEY_ERRORS[problem] } as never);
  const before = await playIntegrityKeyView(c.env);
  // Audited first, with the service account's email only; a failed save settles the row
  const email = (JSON.parse(String(value)) as { client_email: string }).client_email.trim();
  const auditId = await writeAudit(c.env.REPORTS_DB, {
    ...AUDIT,
    action: before.set ? 'play-integrity-key-replace' : 'play-integrity-key-set',
    actorId: actorOf(c),
    details: { clientEmail: email },
    ...(before.set ? { previous: { clientEmail: before.clientEmail } } : {}),
  });
  try {
    const out = await savePlayIntegrityKey(c.env, String(value), actor(c));
    return ok(c, { playIntegrityKey: out.view, test: out.test });
  } catch (error) {
    await settleAudit(c.env.REPORTS_DB, auditId, error);
    throw error;
  }
});

app.post('/test', async (c) => {
  if (!isSuperAdmin(auth(c)?.roles)) return forbidden(c);
  if (!c.env.SEARCH_DB) return unavailable(c);
  const out = await testPlayIntegrityKey(c.env, actor(c));
  if (!out) return apiError(c, 404, 'not_set', { error: 'No key is set' });
  await writeAudit(c.env.REPORTS_DB, { ...AUDIT, action: 'play-integrity-key-test', actorId: actorOf(c), details: { clientEmail: out.clientEmail, ok: out.test.ok, code: out.test.code } });
  return ok(c, { playIntegrityKey: out.view, test: out.test });
});

app.delete('/', async (c) => {
  if (!isSuperAdmin(auth(c)?.roles)) return forbidden(c);
  if (!c.env.SEARCH_DB) return unavailable(c);
  const before = await playIntegrityKeyView(c.env);
  if (!before.set) return apiError(c, 404, 'not_set', { error: 'No key is set' });
  // While Play Integrity is on, the key it uses cannot go unless the worker secret takes over
  const { settings } = await readMobileApps(c.env.REPORTS_DB, mobileAppsEnvironment(c.env.ENVIRONMENT), brandOfEnv(c.env).apps);
  const bound = await playIntegrityBound(c.env, actorOf(c));
  if (settings.android.playIntegrity.enabled && bound !== true) {
    return apiError(c, 409, 'in_use', { error: 'Turn Play Integrity off and save before removing its key' });
  }
  const auditId = await writeAudit(c.env.REPORTS_DB, { ...AUDIT, action: 'play-integrity-key-remove', actorId: actorOf(c), details: { clientEmail: before.clientEmail }, previous: { clientEmail: before.clientEmail } });
  try {
    await removePlayIntegrityKey(c.env, actor(c));
  } catch (error) {
    await settleAudit(c.env.REPORTS_DB, auditId, error);
    throw error;
  }
  return ok(c, { playIntegrityKey: await playIntegrityKeyView(c.env, bound === true) });
});

app.onError((error, c) => {
  logger.error('[MobileApps] Play Integrity key request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

export default app;
