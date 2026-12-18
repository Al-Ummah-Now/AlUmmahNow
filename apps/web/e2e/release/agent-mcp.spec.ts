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
 *
 * The connect relay (`mcp.<env>/connect`, AUN-AGENTS §5.4; #2279 + Auth #585): every run checks
 * the deployed pages that need no link (unknown or missing link: 410, the mismatch and sign-in
 * notices in en and ar, a stray callback), so a broken relay never shows 503. When agents are on
 * and a tool can mint a link (`aun_manage_youtube_import` connect: the token has import:write, the
 * run account a channel, YouTube import is configured), one link for account A is opened three
 * ways: signed out (Auth's sign-in, never a 503), signed in as another run account B (403
 * identity_mismatch, nothing to continue) and as A (the Continue page: B used nothing up). A then
 * cancels it, so it ends without anyone going to Google. Where no link can be minted the run says
 * why and keeps the page checks.
 */
import { createHash, randomBytes } from 'crypto';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { chromium, expect, type Page } from '@playwright/test';
import { test, type DataScope } from './builders';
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
      status?: string;
      url?: string;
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

/**
 * Whether the site's agentAccess switch is on for this run. A manual QA run with the seeded super
 * admin turns it on, then back as it was in cleanup.
 */
async function agentAccessForRun(token: string, ownData: DataScope): Promise<{ switchOn: boolean; superAdmin: { token: string } | null }> {
  if ((await agentSwitch(token))?.effective === true) return { switchOn: true, superAdmin: null };
  const superAdmin = await superAdminSession();
  if (!superAdmin) return { switchOn: false, superAdmin: null };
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
  return { switchOn: true, superAdmin };
}

/** Lets the run account use agents (Admin → user → Agent access: Allow); the override is cleared afterwards. */
async function allowAgents(token: string, user: WebUser, ownData: DataScope): Promise<void> {
  const allow = await adminApi(token, `/api/content/users/${encodeURIComponent(user.userId)}/agent-access`, {
    method: 'PUT',
    body: JSON.stringify({ override: 'allow', reason: 'Release E2E: agent connects through the MCP gateway' }),
  });
  expect(allow.status, `allowing agents for the run account: ${await allow.clone().text()}`).toBe(200);
  ownData.onCleanup('agent access override', () =>
    adminApi(token, `/api/content/users/${encodeURIComponent(user.userId)}/agent-access`, { method: 'PUT', body: JSON.stringify({ override: null }) }),
  );
}

/** One stateless tools/call (MCP 2025-11-25, no session; what ChatGPT and `aun mcp` send). */
async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; body: ToolAnswer }> {
  const res = await fetch(MCP[releaseEnv()], {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  // A Streamable HTTP answer may come as one SSE event
  const json = text.trimStart().startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? '{}');
  return { status: res.status, body: JSON.parse(json) as ToolAnswer };
}

/** The sign-in an agent makes: authorize for the gateway's resource, allow on the consent screen, the code for tokens. */
async function agentSignIn(page: Page, user: WebUser, scopes = SCOPES): Promise<AgentTokens> {
  const tokens = await agentSignInOrRefusal(page, user, scopes);
  expect(typeof tokens === 'string' ? tokens : null, 'the sign-in was refused').toBeNull();
  return tokens as AgentTokens;
}

type AgentTokens = { access_token: string; refresh_token?: string; scope?: string };

/** agentSignIn, but Auth refusing the scopes (invalid_scope, access_denied) comes back as its error code. */
async function agentSignInOrRefusal(page: Page, user: WebUser, scopes: string): Promise<AgentTokens | string> {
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
    return await authorizeAndRedeem(page, user, redirect, () => callback, scopes);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Authorize in the browser, allow on the consent screen, then redeem the code the listener received. */
async function authorizeAndRedeem(page: Page, user: WebUser, redirect: string, received: () => URL | null, scopes: string): Promise<AgentTokens | string> {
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
    scope: scopes,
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
  // The browser is signed in already (sign-up); Auth may still ask for the password, or refuse the scopes outright
  const consent = page.locator('form[action*="consent"] button[value="allow"]');
  const password = page.locator('input[type="password"]');
  await expect
    .poll(async () => received() !== null || (await consent.or(password).first().isVisible()), { message: 'the consent screen (or the password form)', timeout: 45_000 })
    .toBe(true);
  const early = received()?.searchParams.get('error');
  if (early === 'invalid_scope' || early === 'access_denied') return early;
  if (!received()) {
    if (await password.isVisible()) {
      await submitPasswordSignIn(page, user.email);
      await expect(consent, 'the consent screen').toBeVisible({ timeout: 45_000 });
    }
    await consent.click();
  }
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
  return tokens as AgentTokens;
}

test.describe('Release: agent connects through the MCP gateway', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(() => {
    test.skip(!(releaseEnv() in MCP), 'QA and stage only: the gateway is deployed there and Auth has agent access on');
  });

  test('sign in, call a read-only tool, sign out everywhere: the call is refused', async ({ page, ownData }) => {
    test.setTimeout(6 * 60_000);
    const admin = await workerAdminPage();
    const token = await adminToken(admin);
    const { switchOn, superAdmin } = await agentAccessForRun(token, ownData);
    const path = switchOn ? `on${superAdmin ? ' (turned on for this run by the QA super admin)' : ''}: the full call` : 'off: the call stops at the videos API gate (feature_off)';
    test.info().annotations.push({ type: 'agentAccess', description: path });
    // In the run log too, so a report can say which path ran
    console.log(`[agent-mcp] ${releaseEnv()}: agentAccess switch ${path}`);

    const user = await ownData.createUser(page, 'rel-agent-mcp');
    await allowAgents(token, user, ownData);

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
  test('connect relay: the pages that need no link answer, never 503', async () => {
    const origin = new URL(MCP[releaseEnv()]).origin;
    const get = async (path: string, lang?: 'ar') => {
      const res = await fetch(`${origin}${path}`, { redirect: 'manual', headers: lang ? { 'Accept-Language': 'ar' } : {} });
      return { status: res.status, html: await res.text() };
    };
    const kindOf = (html: string) => html.match(/<main[^>]*\sdata-kind="([a-z]+)"/)?.[1];

    // No link, an unknown link and a callback with no check in flight: the "link has ended" page
    for (const path of ['/connect', `/connect?e=${b64url(randomBytes(24))}`, `/connect/callback?state=${b64url(randomBytes(24))}`]) {
      const page = await get(path);
      expect([page.status, kindOf(page.html)], `GET ${path.split('?')[0]}`).toEqual([410, 'gone']);
    }

    // The mismatch notice (what another account sees), in Arabic from its language button: 403 identity_mismatch
    const nonce = b64url(randomBytes(24));
    const mismatch = await get(`/connect/notice?k=mismatch&e=${nonce}&lang=ar`);
    expect(mismatch.status, 'the mismatch notice').toBe(403);
    expect(mismatch.html, 'the mismatch notice names identity_mismatch').toMatch(/<main[^>]*data-kind="mismatch"[^>]*data-error="identity_mismatch"/);
    expect(mismatch.html, 'in Arabic, right to left').toMatch(/<html lang="ar" dir="rtl"/);
    expect(mismatch.html, '"Sign in as someone else" opens Auth\'s account chooser for the same link').toContain(`href="/connect?e=${nonce}&amp;switch=1&amp;lang=ar"`);
    expect(mismatch.html, 'nothing to continue').not.toContain('data-testid="connect-continue"');

    // The sign-in notice in English (the language button back): 403 login_required, a way to sign in
    const signin = await get(`/connect/notice?k=signin&e=${nonce}&lang=en`);
    expect(signin.status, 'the sign-in notice').toBe(403);
    expect(signin.html).toMatch(/<main[^>]*data-kind="signin"[^>]*data-error="login_required"/);
    expect(signin.html).toMatch(/<html lang="en" dir="ltr"/);
    expect(signin.html).toContain('data-testid="connect-signin"');

    // The page's own files (CSP: self only)
    const css = await fetch(`${origin}/connect.css`);
    expect(css.status, 'the connect page stylesheet').toBe(200);
  });

  test('connect link: signed out signs in, another account is refused (403), its own account continues', async ({ page, browser, ownData }) => {
    test.setTimeout(8 * 60_000);
    const origin = new URL(MCP[releaseEnv()]).origin;
    const skipLink = (why: string): never => {
      test.info().annotations.push({ type: 'connect link', description: `not minted: ${why}` });
      console.log(`[agent-mcp] ${releaseEnv()}: connect link not minted (${why}); the relay pages are checked by the test above`);
      test.skip(true, why);
      throw new Error(`unreachable: skipped (${why})`);
    };

    const token = await adminToken(await workerAdminPage());
    const { switchOn } = await agentAccessForRun(token, ownData);
    if (!switchOn) return skipLink('the agentAccess switch is off');

    // Account A: a creator with a channel, agents allowed, signed in for the gateway with import:write
    const owner = await ownData.createUser(page, 'rel-agent-connect');
    await ownData.grantCreator(owner);
    const channelId = await ownData.createChannel(owner);
    await allowAgents(token, owner, ownData);
    const tokens = await agentSignInOrRefusal(page, owner, `${SCOPES} import:write`);
    if (typeof tokens === 'string') return skipLink(`Auth refused import:write for ${CLIENT_ID} (${tokens})`);
    if (!(tokens.scope ?? '').split(' ').includes('import:write')) return skipLink(`the token was not given import:write (${tokens.scope ?? 'no scope'})`);

    // The tool mints the relay link (Google's own link stays behind it). The videos API may still read a
    // just-turned-on agentAccess switch as off for a few seconds; only poll for that gate, never for a
    // permanent youtubeImport feature_off.
    let minted = await callTool(tokens.access_token, 'aun_manage_youtube_import', { action: 'connect', channel_id: channelId });
    await expect
      .poll(
        async () => {
          const err = minted.body.result?.structuredContent?.error;
          if (err?.code !== 'feature_off' || err.feature !== 'agentAccess') return 'answered';
          minted = await callTool(tokens.access_token, 'aun_manage_youtube_import', { action: 'connect', channel_id: channelId });
          const nextErr = minted.body.result?.structuredContent?.error;
          return nextErr?.code === 'feature_off' && nextErr.feature === 'agentAccess' ? 'agentAccess_off' : 'answered';
        },
        { message: 'the videos API sees agentAccess on', timeout: 90_000, intervals: [5_000] },
      )
      .toBe('answered');
    const answer = minted.body.result?.structuredContent;
    const errCode = answer?.error?.code;
    const link = answer?.url;
    if (errCode === 'feature_off' || errCode === 'connect_unavailable' || errCode === 'insufficient_scope') {
      // YouTube import off or not configured here (no Google client), or scope unavailable: no link to open
      return skipLink(`aun_manage_youtube_import connect: ${JSON.stringify(answer?.error ?? {}).slice(0, 200)}`);
    }
    expect(minted.status, `aun_manage_youtube_import connect HTTP status: ${JSON.stringify(minted.body).slice(0, 200)}`).toBe(200);
    expect(minted.body.result?.isError, `aun_manage_youtube_import connect error: ${JSON.stringify(answer?.error ?? minted.body.error ?? {}).slice(0, 200)}`).not.toBe(true);
    expect(answer?.status, `aun_manage_youtube_import connect status: ${JSON.stringify(answer ?? {}).slice(0, 200)}`).toBe('open_link');
    expect(typeof link, 'aun_manage_youtube_import returned a relay URL').toBe('string');
    if (typeof link !== 'string') throw new Error('aun_manage_youtube_import did not return a relay URL');
    const parsedLink = new URL(link);
    expect(parsedLink.origin, 'the agent gets the relay link, never Google\'s').toBe(origin);
    expect(parsedLink.pathname, 'the relay link path').toBe('/connect');
    expect(parsedLink.searchParams.get('e'), 'the relay link nonce').toMatch(/^[A-Za-z0-9_-]{32}$/);
    test.info().annotations.push({ type: 'connect link', description: 'minted by aun_manage_youtube_import: signed out, another account and the owner checked' });

    const main = (p: Page) => p.locator('main#main');
    /** The relay's own answers on the way (Auth's hops are not ours to judge): none may be a 5xx */
    const relayErrors = (p: Page) => {
      const seen: string[] = [];
      p.on('response', (r) => {
        if (r.url().startsWith(origin) && r.request().isNavigationRequest() && r.status() >= 500) seen.push(`${r.status()} ${new URL(r.url()).pathname}`);
      });
      return seen;
    };

    // 1. Signed out: the silent check finds no one and goes to Auth's sign-in form (or the sign-in notice), never 503
    const outContext = await browser.newContext();
    try {
      const out = await outContext.newPage();
      const outErrors = relayErrors(out);
      await out.goto(link);
      const authForm = out.locator('input[type="email"], input[name="email"], input[type="password"]').first();
      await expect(authForm.or(out.locator('main#main[data-kind="signin"]')), 'signed out: Auth\'s sign-in (or the sign-in notice)').toBeVisible({ timeout: 45_000 });
      if (await authForm.isVisible()) expect(new URL(out.url()).origin, 'the sign-in form is Auth\'s').toBe(new URL(target().auth).origin);
      expect(outErrors, 'the relay never answered 5xx').toEqual([]);
    } finally {
      await outContext.close();
    }

    // 2. Signed in as another person (B, a run account of its own, erased afterwards): 403 identity_mismatch
    const otherContext = await browser.newContext();
    try {
      const other = await otherContext.newPage();
      await ownData.createUser(other, 'rel-agent-connect-b');
      const otherErrors = relayErrors(other);
      const refused = await other.goto(link);
      await expect(main(other), 'another account sees the mismatch notice').toHaveAttribute('data-kind', 'mismatch', { timeout: 45_000 });
      expect(refused?.status(), 'another account: 403').toBe(403);
      await expect(main(other)).toHaveAttribute('data-error', 'identity_mismatch');
      await expect(other.getByTestId('connect-continue'), 'nothing to continue').toHaveCount(0);
      await expect(other.getByTestId('connect-switch'), '"Sign in as someone else"').toBeVisible();
      expect(otherErrors, 'the relay never answered 5xx').toEqual([]);
    } finally {
      await otherContext.close();
    }

    // 3. Its own person: the silent check passes and the Continue page names YouTube. B used nothing up
    const ownErrors = relayErrors(page);
    const shown = await page.goto(link);
    await expect(main(page), 'the owner sees the Continue page').toHaveAttribute('data-kind', 'continue', { timeout: 45_000 });
    expect(shown?.status(), 'the Continue page').toBe(200);
    await expect(page.getByTestId('connect-continue')).toBeVisible();
    await expect(page.locator('#ep-title')).toContainText('YouTube');
    expect(ownErrors, 'the relay never answered 5xx').toEqual([]);

    // Cancel: the link ends without going to Google, and is gone afterwards
    await page.getByTestId('connect-cancel').click();
    await expect(main(page), 'cancelled').toHaveAttribute('data-kind', 'cancelled', { timeout: 30_000 });
    const after = await page.goto(link);
    expect(after?.status(), 'a cancelled link has ended').toBe(410);
    await expect(main(page)).toHaveAttribute('data-kind', 'gone');
  });
});
