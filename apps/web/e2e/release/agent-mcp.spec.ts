/**
 * Release regression: an agent connects through the MCP gateway end to end (wiki AUN-AGENTS §3.2,
 * §4.2, §5). One run account, the way an assistant or `aun mcp` does it:
 *
 *   1. An admin allows the account to use agents (Admin → user → Agent access: Allow).
 *   2. The account signs in for the gateway's resource as `aun-cli` (authorization code + PKCE,
 *      loopback redirect) and allows it on Auth's consent screen; the code becomes an
 *      MCP-audience token.
 *   3. `aun_whoami` through `mcp.<env>/mcp`: the gateway exchanges the token at Auth (RFC 8693, its
 *      client `aun-mcp-gateway`) and calls api-videos through the agent gate; the answer names the
 *      account and the app.
 *   4. The person signs out of all devices (Auth `/account/sign-out-all`): the same call is refused
 *      within the revocation bound, and the refresh token no longer works.
 *
 * While the site's `agentAccess` switch is off (super admin only, Admin → Features), step 3 checks
 * the videos API's gate answer instead (404 feature_off): the exchanged token still reached it. A
 * manual QA run (release-e2e.yml dispatched with env qa) is given the seeded QA super admin
 * (E2E_SUPERADMIN_EMAIL / E2E_SUPERADMIN_PASSWORD): it turns the switch on for the run, so step 3
 * gets the full answer and a second read-only tool (`aun_list_channels`) runs, then puts the switch
 * back as it was. The override is cleared and the account erased afterwards. Deployed only: it
 * needs the real gateway.
 */
import { createHash, randomBytes } from 'crypto';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { chromium, expect, type Page } from '@playwright/test';
import { test } from './builders';
import { workerAdminPage } from './admin-session';
import { releaseEnv, target } from './targets';
import { submitPasswordSignIn, type WebUser } from './web-session';

// Signs a user up and in: no trace or video (they would record the session)
test.use({ trace: 'off', video: 'off' });

const CLIENT_ID = 'aun-cli';
const MCP: Record<string, string> = {
  qa: 'https://mcp.qa.alummahnow.net/mcp',
  stage: 'https://mcp.stage.alummahnow.net/mcp',
};
const SCOPES = 'channels:read videos:read';
/** Gateway cache (10 s) plus the KV edge cache (30 s), with room for a slow edge */
const REVOCATION_BOUND_MS = 90_000;

const b64url = (b: Buffer) => b.toString('base64url');

/** The parts of a JSON-RPC answer to tools/call this spec reads */
interface ToolAnswer {
  result?: {
    isError?: boolean;
    content?: unknown;
    structuredContent?: {
      user?: { id?: string };
      app?: { clientId?: string };
      channels?: unknown;
      error?: { code?: string; status?: number; feature?: string };
    };
  };
  error?: unknown;
}

/** The admin's own access token, from admin-web's session cookie (JSON with the two tokens). */
async function adminToken(page: Page): Promise<string> {
  const cookie = (await page.context().cookies(target().adminWeb)).find((c) => c.name === 'admin_session');
  expect(cookie, 'admin-web has an admin_session cookie').toBeTruthy();
  let raw = cookie!.value;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Not encoded
  }
  const parsed = JSON.parse(raw) as { accessToken?: string };
  expect(parsed.accessToken, 'the admin session carries an access token').toBeTruthy();
  return parsed.accessToken as string;
}

interface FeatureRow {
  key: string;
  enabled: boolean;
  effective: boolean;
  version: number;
}

async function agentSwitch(token: string): Promise<FeatureRow | undefined> {
  const res = await adminApi(token, '/api/features');
  expect(res.status, 'GET /api/features').toBe(200);
  const body = (await res.json()) as { result?: { items?: FeatureRow[] } };
  return body.result?.items?.find((f) => f.key === 'agentAccess');
}

/**
 * The seeded super admin's access token (manual QA runs only, see the header), from a browser of
 * its own that is never traced: it types the password. Never signs the account out anywhere.
 */
async function superAdminSession(): Promise<{ token: string; close: () => Promise<void> } | null> {
  const email = process.env.E2E_SUPERADMIN_EMAIL;
  const password = process.env.E2E_SUPERADMIN_PASSWORD;
  if (!email || !password) return null;
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(`${target().adminWeb}/login`);
    await expect(page).toHaveURL(new RegExp(`^${target().auth}`), { timeout: 30_000 });
    await submitPasswordSignIn(page, email, password);
    await expect(page, 'the super admin reaches the admin dashboard').toHaveURL(`${target().adminWeb}/dashboard`, { timeout: 30_000 });
    return { token: await adminToken(page), close: () => browser.close() };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

async function adminApi(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  return fetch(`${target().adminApi}${path}`, { ...init, headers });
}

/** One stateless tools/call (MCP 2025-11-25, no session; what ChatGPT and `aun mcp` send). */
async function callTool(token: string, name: string): Promise<{ status: number; body: ToolAnswer }> {
  const res = await fetch(MCP[releaseEnv()], {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: {} } }),
  });
  const text = await res.text();
  // A Streamable HTTP answer may come as one SSE event
  const json = text.trimStart().startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? '{}');
  return { status: res.status, body: JSON.parse(json) as ToolAnswer };
}

/** The sign-in an agent makes: authorize for the gateway's resource, allow on the consent screen, the code for tokens. */
async function agentSignIn(page: Page, user: WebUser): Promise<{ access_token: string; refresh_token?: string; scope?: string }> {
  // The loopback listener an agent opens (RFC 8252 §7.3): any free port; the client is registered
  // with http://127.0.0.1/callback and Auth sends the browser to the port it was given
  let callback: URL | null = null;
  const server = createServer((req, res) => {
    callback = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Done</title><p>Done</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  try {
    return await authorizeAndRedeem(page, user, redirect, () => callback);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Authorize in the browser, allow on the consent screen, then redeem the code the listener received. */
async function authorizeAndRedeem(page: Page, user: WebUser, redirect: string, received: () => URL | null): Promise<{ access_token: string; refresh_token?: string; scope?: string }> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));
  const url = new URL('/authorize', target().auth);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirect,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: SCOPES,
    resource: MCP[releaseEnv()],
    ui_locales: 'en',
  }).toString();

  // Where the browser went (origin and path only: no codes or tokens), for a failure message
  const hops: string[] = [];
  const where = (u: string) => {
    try {
      const x = new URL(u, target().auth);
      return `${x.origin}${x.pathname}`;
    } catch {
      return '?';
    }
  };
  page.on('response', (r) => {
    if (!r.request().isNavigationRequest() || r.frame() !== page.mainFrame()) return;
    const loc = r.headers()['location'];
    hops.push(`${r.request().method()} ${where(r.url())} ${r.status()}${loc ? ` -> ${where(loc)}` : ''}`);
  });
  page.on('requestfailed', (r) => {
    if (r.isNavigationRequest()) hops.push(`failed ${where(r.url())}: ${r.failure()?.errorText ?? ''}`);
  });

  await page.goto(url.toString());
  // The browser is signed in already (sign-up); Auth may still ask for the password
  const consent = page.locator('form[action*="consent"] button[value="allow"]');
  const password = page.locator('input[type="password"]');
  await expect(consent.or(password).first(), 'the consent screen (or the password form)').toBeVisible({ timeout: 45_000 });
  if (await password.isVisible()) {
    await submitPasswordSignIn(page, user.email);
    await expect(consent, 'the consent screen').toBeVisible({ timeout: 45_000 });
  }
  await consent.click();
  await expect
    .poll(received, { message: `the code reaches the loopback redirect; the browser went: ${hops.join(' | ')}`, timeout: 45_000 })
    .not.toBeNull();
  const back = received() as URL;
  expect(back.searchParams.get('error'), `the sign-in was refused: ${back.searchParams.get('error_description') ?? ''}`).toBeNull();
  expect(back.searchParams.get('state'), 'state comes back unchanged').toBe(state);
  const code = back.searchParams.get('code');
  expect(code, 'an authorization code').toBeTruthy();

  const res = await fetch(new URL('/token', target().auth), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code as string,
      redirect_uri: redirect,
      client_id: CLIENT_ID,
      code_verifier: verifier,
      resource: MCP[releaseEnv()],
    }),
  });
  const tokens = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string; error?: string };
  expect(res.status, `token endpoint: ${tokens.error ?? ''}`).toBe(200);
  expect(tokens.access_token, 'an access token').toBeTruthy();
  const claims = JSON.parse(Buffer.from(tokens.access_token!.split('.')[1], 'base64url').toString('utf8')) as { aud?: unknown };
  expect([claims.aud].flat(), 'the token is for the gateway only').toEqual([MCP[releaseEnv()]]);
  return tokens as { access_token: string; refresh_token?: string; scope?: string };
}

test.describe('Release: agent connects through the MCP gateway', () => {
  test.beforeAll(() => {
    test.skip(!(releaseEnv() in MCP), 'QA and stage only: the gateway is deployed there and Auth has agent access on');
  });

  test('sign in, call a read-only tool, sign out everywhere: the call is refused', async ({ page, ownData }) => {
    test.setTimeout(6 * 60_000);
    const admin = await workerAdminPage();
    const token = await adminToken(admin);

    let switchOn = (await agentSwitch(token))?.effective === true;
    // A manual QA run with the seeded super admin turns the switch on for this run, then back as it was
    const superAdmin = switchOn ? null : await superAdminSession();
    if (superAdmin) {
      ownData.onCleanup('super admin session', () => superAdmin.close());
      const before = await agentSwitch(superAdmin.token);
      expect(before, 'the agentAccess switch is listed').toBeTruthy();
      const on = await adminApi(superAdmin.token, '/api/features/agentAccess', {
        method: 'PUT',
        body: JSON.stringify({ enabled: true, expectedVersion: before!.version, reason: 'Release E2E: agent connects through the MCP gateway' }),
      });
      expect(on.status, `turning agentAccess on: ${await on.clone().text()}`).toBe(200);
      ownData.onCleanup('agentAccess switch back as it was', async () => {
        const now = await agentSwitch(superAdmin.token);
        if (!now || now.enabled === before!.enabled) return;
        const back = await adminApi(superAdmin.token, '/api/features/agentAccess', {
          method: 'PUT',
          body: JSON.stringify({ enabled: before!.enabled, expectedVersion: now.version, reason: 'Release E2E: back as it was' }),
        });
        expect(back.status, `agentAccess back to ${before!.enabled}: ${await back.clone().text()}`).toBe(200);
        console.log(`[agent-mcp] ${releaseEnv()}: agentAccess switch back to ${before!.enabled ? 'on' : 'off'}`);
      });
      await expect.poll(async () => (await agentSwitch(superAdmin.token))?.effective, { message: 'agentAccess is in effect', timeout: 30_000 }).toBe(true);
      switchOn = true;
    }
    const path = switchOn ? `on${superAdmin ? ' (turned on for this run by the QA super admin)' : ''}: the full call` : 'off: the call stops at the videos API gate (feature_off)';
    test.info().annotations.push({ type: 'agentAccess', description: path });
    // In the run log too, so a report can say which path ran
    console.log(`[agent-mcp] ${releaseEnv()}: agentAccess switch ${path}`);

    const user = await ownData.createUser(page, 'rel-agent-mcp');
    const allow = await adminApi(token, `/api/content/users/${encodeURIComponent(user.userId)}/agent-access`, {
      method: 'PUT',
      body: JSON.stringify({ override: 'allow', reason: 'Release E2E: agent connects through the MCP gateway' }),
    });
    expect(allow.status, `allowing agents for the run account: ${await allow.clone().text()}`).toBe(200);
    ownData.onCleanup('agent access override', () =>
      adminApi(token, `/api/content/users/${encodeURIComponent(user.userId)}/agent-access`, { method: 'PUT', body: JSON.stringify({ override: null }) }),
    );

    const tokens = await agentSignIn(page, user);

    // The gateway exchanges the token at Auth and calls the videos API as the person. Right after the
    // switch is turned on, the videos API may still read it as off for a few seconds (its cache)
    let first = await callTool(tokens.access_token, 'aun_whoami');
    if (superAdmin) {
      await expect
        .poll(
          async () => {
            first = await callTool(tokens.access_token, 'aun_whoami');
            return first.body.result?.structuredContent?.error?.code ?? 'answered';
          },
          { message: 'the videos API sees agentAccess on', timeout: 90_000, intervals: [5_000] },
        )
        .not.toBe('feature_off');
    }
    const detail = JSON.stringify(first.body.result?.structuredContent ?? first.body.error ?? {}).slice(0, 300);
    expect(first.status, `the gateway answers the call: ${detail}`).toBe(200);
    if (switchOn) {
      expect(first.body.result?.isError, `aun_whoami answered with an error: ${detail}`).toBe(false);
      expect(first.body.result?.structuredContent?.user?.id, 'acting for the run account').toBe(user.userId);
      expect(first.body.result?.structuredContent?.app?.clientId, 'as the app that signed in').toBe(CLIENT_ID);
      expect(Array.isArray(first.body.result?.structuredContent?.channels), 'the channels came from the videos API (the exchange worked)').toBe(true);
      // A second read-only tool through the same token
      const channels = await callTool(tokens.access_token, 'aun_list_channels');
      const channelsDetail = JSON.stringify(channels.body.result?.structuredContent ?? channels.body.error ?? {}).slice(0, 300);
      expect(channels.status, `aun_list_channels: ${channelsDetail}`).toBe(200);
      expect(channels.body.result?.isError, `aun_list_channels answered with an error: ${channelsDetail}`).toBe(false);
      expect(channels.body.result?.structuredContent?.channels, 'aun_list_channels lists the account\'s channels').toBeDefined();
      console.log(`[agent-mcp] ${releaseEnv()}: aun_whoami and aun_list_channels answered for the run account`);
    } else {
      // The exchanged token reached the videos API, whose agent gate refuses while the site switch is off.
      // A failed exchange would be 401 unauthorized or service_unavailable instead.
      const error = first.body.result?.structuredContent?.error;
      expect(first.body.result?.isError, `aun_whoami: ${detail}`).toBe(true);
      expect([error?.status, error?.code], `the videos API's agent gate answered (the exchange worked): ${detail}`).toEqual([404, 'feature_off']);
    }

    // The person signs out of every device
    const out = await fetch(new URL('/account/sign-out-all', target().auth), { method: 'POST', headers: { Authorization: `Bearer ${user.accessToken}` } });
    expect(out.status, 'sign out of all devices').toBe(200);

    // Refused within the revocation bound: by the gateway's revocation check, or by Auth at the exchange
    await expect
      .poll(
        async () => {
          const after = await callTool(tokens.access_token, 'aun_whoami');
          return after.status === 401 ? 'refused' : `answered ${JSON.stringify(after.body.result?.structuredContent ?? {}).slice(0, 120)}`;
        },
        { message: 'the call is still answered after signing out everywhere', timeout: REVOCATION_BOUND_MS, intervals: [5_000] },
      )
      .toBe('refused');

    if (tokens.refresh_token) {
      const refresh = await fetch(new URL('/token', target().auth), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID }),
      });
      expect(refresh.ok, 'the refresh token no longer works').toBe(false);
    }
  });
});
