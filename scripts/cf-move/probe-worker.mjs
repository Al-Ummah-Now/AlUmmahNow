// Temporary credential probe Worker for the Cloudflare account move (side job audit-secrets, credentials.ts).
//
// cf-move deploys this module for one run and deletes it when the run ends. It is bound to the Secrets Store entries
// that hold account-bound credentials, so their values never leave Cloudflare and never reach the runner. Each check
// is read-only against the TARGET account (the one harmless exception is a cache purge of one URL that never exists,
// the same probe scripts/media-cdn/apply.ts uses). Responses carry check names, HTTP statuses, Cloudflare error codes,
// presence flags and keyed digests only. Nothing logs.

const encoder = new TextEncoder();
const API = 'https://api.cloudflare.com/client/v4';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});
}

function sameText(left, right) {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function secret(binding) {
  if (!binding) return '';
  try {
    return (await binding.get()) ?? '';
  } catch {
    return '';
  }
}

/** HMAC-SHA-256 of a value under the run's nonce: lets the runner compare a value it knows without seeing this one. */
async function digest(nonce, value) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(nonce), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** One Cloudflare API call: status, success and error codes only, never the body. */
async function cf(token, method, path, body) {
  try {
    const res = await fetch(API + path, {
      method, redirect: 'manual',
      headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    const graphErrors = Array.isArray(data?.errors) && data.errors.length > 0;
    const ok = res.ok && (path === '/graphql' ? !graphErrors && data?.data != null : data?.success === true);
    const codes = Array.isArray(data?.errors) ? data.errors.map(e => e?.code).filter(c => Number.isInteger(c)).slice(0, 5) : [];
    // GraphQL refusals carry no code; "not authorized" is the only text kept (a fixed phrase, no ids).
    const refused = graphErrors && data.errors.some(e => /not authorized|does not have permission/i.test(String(e?.message ?? '')));
    return {ok, status: res.status, codes, refused, result: ok ? data?.result : undefined};
  } catch {
    return {ok: false, status: 0, codes: [], refused: false};
  }
}

/** User-owned tokens verify at /user, account-owned ones at their account (only the target is ever asked). */
async function verify(token, account) {
  const user = await cf(token, 'GET', '/user/tokens/verify');
  if (user.ok) return {...user, owner: 'user', active: user.result?.status === 'active'};
  const owned = await cf(token, 'GET', '/accounts/' + account + '/tokens/verify');
  return {...owned, owner: owned.ok ? 'account' : 'unknown', active: owned.ok && owned.result?.status === 'active'};
}

const strip = ({result, ...rest}) => rest;

async function probeToken(name, token, input) {
  if (!token) return [{secret: name, check: 'present', ok: false, status: 0, codes: []}];
  const checks = [];
  const v = await verify(token, input.account);
  checks.push({secret: name, check: 'token verify (' + v.owner + ')', ...strip(v), ok: v.ok && v.active});
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  if (name === 'media-cdn-api-token') {
    checks.push({secret: name, check: 'cache purge of one nonexistent URL', ...strip(await cf(token, 'POST', '/zones/' + input.mediaZone + '/purge_cache', {files: [input.probeUrl]}))});
    checks.push({secret: name, check: 'account analytics (R2)', ...strip(await cf(token, 'POST', '/graphql', {
      query: 'query($a: String!, $d: Date!) { viewer { accounts(filter: { accountTag: $a }) { r2OperationsAdaptiveGroups(limit: 1, filter: { date_geq: $d }) { sum { requests } } } } }',
      variables: {a: input.account, d: day},
    }))});
    checks.push({secret: name, check: 'zone analytics (alummahnow.net)', ...strip(await cf(token, 'POST', '/graphql', {
      query: 'query($z: String!, $d: Date!) { viewer { zones(filter: { zoneTag: $z }) { httpRequestsAdaptiveGroups(limit: 1, filter: { date_geq: $d }) { count } } } }',
      variables: {z: input.mediaZone, d: day},
    }))});
    // The cost collector's inventory reads (docs/cost-monitoring/README.md §2.5): reported, not required here.
    for (const [label, path] of [['Workers Scripts Read', '/workers/scripts'], ['R2 Read', '/r2/buckets?per_page=1'], ['D1 Read', '/d1/database?per_page=1'],
      ['KV Read', '/storage/kv/namespaces?per_page=1'], ['Queues Read', '/queues?per_page=1'], ['Containers Read', '/containers/applications']]) {
      checks.push({secret: name, check: 'inventory: ' + label, optional: true, ...strip(await cf(token, 'GET', '/accounts/' + input.account + path))});
    }
  } else if (name === 'sites-saas-token') {
    checks.push({secret: name, check: 'custom hostnames read (alummahnow.org)', ...strip(await cf(token, 'GET', '/zones/' + input.saasZone + '/custom_hostnames?per_page=5'))});
  } else if (name === 'cloudflare-token-manager') {
    checks.push({secret: name, check: 'account tokens read', ...strip(await cf(token, 'GET', '/accounts/' + input.account + '/tokens?per_page=5'))});
    checks.push({secret: name, check: 'Secrets Store read', ...strip(await cf(token, 'GET', '/accounts/' + input.account + '/secrets_store/stores'))});
  }
  return checks;
}

async function count(db, sql, bind) {
  if (!db) return {present: null, error: 'unbound'};
  try {
    const row = await db.prepare(sql).bind(bind).first();
    return {present: Number(row?.n ?? 0) > 0};
  } catch (error) {
    return {present: null, error: /no such table/i.test(String(error?.message)) ? 'no table' : 'unreadable'};
  }
}

async function head(bucket, key) {
  if (!bucket) return {present: null, error: 'unbound'};
  try {
    const object = await bucket.head(key);
    return object ? {present: true, uploaded: object.uploaded?.toISOString?.() ?? null} : {present: false};
  } catch {
    return {present: null, error: 'unreadable'};
  }
}

/**
 * store-turnstile: siteverify of a token that can never be valid, with the candidate secret (a Worker secret of this
 * run). Turnstile's fixed error codes only. A working secret answers invalid-input-response.
 */
async function turnstile(candidate) {
  if (typeof candidate !== 'string' || !candidate) return {codes: ['missing-input-secret']};
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({secret: candidate, response: 'al-ummah-cf-move-probe-invalid-token'}),
    });
    const data = await res.json().catch(() => null);
    const codes = Array.isArray(data?.['error-codes']) ? data['error-codes'].map(String).filter(code => /^[a-z-]{1,40}$/.test(code)).slice(0, 5) : [];
    return {codes: data?.success === true ? ['unexpected-success'] : codes};
  } catch {
    return {codes: ['siteverify-unreachable']};
  }
}

export default {
  async fetch(request, env) {
    const expected = env.PROBE_AUTH;
    if (typeof expected !== 'string' || expected.length < 32 ||
        !sameText(request.headers.get('authorization') ?? '', 'Bearer ' + expected)) return json({error: 'unauthorized'}, 401);
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/turnstile') return json(await turnstile(env.CANDIDATE));
    if (request.method !== 'POST' || path !== '/probe') return json({error: 'not found'}, 404);
    let input;
    try {
      input = await request.json();
    } catch {
      return json({error: 'bad request'}, 400);
    }
    const hex32 = /^[a-f0-9]{32}$/;
    if (!hex32.test(input?.account ?? '') || !hex32.test(input?.mediaZone ?? '') || !hex32.test(input?.saasZone ?? '') ||
        typeof input?.nonce !== 'string' || input.nonce.length < 32 || !/^https:\/\/media\.alummahnow\.net\/pub\/_access-check\/[a-z-]+$/.test(input?.probeUrl ?? '')) {
      return json({error: 'bad request'}, 400);
    }
    const checks = [];
    for (const [name, binding] of [['media-cdn-api-token', env.MEDIA], ['sites-saas-token', env.SAAS], ['cloudflare-token-manager', env.MANAGER]]) {
      checks.push(...await probeToken(name, await secret(binding), input));
    }
    const digests = {};
    for (const [name, binding] of [['turnstile-secret', env.TS], ['turnstile-secret-test', env.TS_TEST]]) {
      const value = await secret(binding);
      digests[name] = value ? await digest(input.nonce, value) : null;
    }
    const overrides = {};
    for (const envName of ['production', 'stage', 'qa']) {
      const key = envName.toUpperCase();
      overrides[envName] = {
        'admin: Platform settings → Credentials (cloudflare-media)': await head(env['GS_' + key], 'credentials/cloudflare-media.json'),
        'admin: Platform settings → Credentials (token manager)': await head(env['GS_' + key], 'credentials/cloudflare-token-manager.json'),
        'admin: Costs → Connections (Cloudflare)': await count(env['COSTS_' + key], 'SELECT COUNT(*) AS n FROM cost_credentials WHERE provider = ?', 'cloudflare'),
        'admin: Delivery → troubleshoot token': await count(env['REPORTS_' + key], 'SELECT COUNT(*) AS n FROM site_settings WHERE key = ?', 'ops:cloudflare-troubleshoot-token'),
      };
    }
    return json({checks, digests, overrides});
  },
};
