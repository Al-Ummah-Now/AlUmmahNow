// Temporary Secrets Store relay Worker for the Cloudflare account move.
//
// cf-move deploys this module twice per run and deletes both copies when the step ends:
// - In the source account with TARGET_* secrets, where POST /relay copies each bound value into the target store.
// - In the target account without TARGET_* secrets, where only POST /digests is used to verify the copies.
//
// Secret values never leave this Worker except in the body of the Secrets Store API write. Responses carry
// names, statuses, HTTP status numbers, Cloudflare error codes and HMAC-SHA256 digests keyed with the
// per-run DIGEST_KEY. Nothing here logs. Keep it that way: do not add console calls or echo API messages.

const api = 'https://api.cloudflare.com/client/v4';
const encoder = new TextEncoder();
// Keep in step with maxBatch in relay.ts. Workers modules export only the handler.
const maxBatch = 20;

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

function authorized(request, env) {
  const expected = env.RELAY_AUTH;
  if (typeof expected !== 'string' || expected.length < 32) return false;
  return sameText(request.headers.get('authorization') ?? '', 'Bearer ' + expected);
}

function catalog(env) {
  // The catalog is split over RELAY_SECRETS_000, RELAY_SECRETS_001, ... (one text binding is limited to about 5 kB).
  const keys = Object.keys(env).filter(key => key === 'RELAY_SECRETS' || /^RELAY_SECRETS_\d{3}$/.test(key)).sort();
  const rows = keys.flatMap(key => JSON.parse(env[key]));
  return new Map(rows.map(row => [row.name, row]));
}

async function digest(key, value) {
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(key), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readValue(env, row) {
  const binding = row && env[row.binding];
  if (!binding || typeof binding.get !== 'function') return {status: 'unknown'};
  try {
    const value = await binding.get();
    return typeof value === 'string' ? {value} : {status: 'read-failed'};
  } catch {
    return {status: 'read-failed'};
  }
}

async function names(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return undefined;
  }
  const list = body?.names;
  if (!Array.isArray(list) || !list.length || list.length > maxBatch || list.some(name => typeof name !== 'string')) return undefined;
  return {names: list, existing: body.existing && typeof body.existing === 'object' ? body.existing : {}};
}

async function digests(env, list) {
  const rows = catalog(env);
  const results = [];
  for (const name of list) {
    const read = await readValue(env, rows.get(name));
    results.push(read.status ? {name, status: read.status} : {name, status: 'ok', digest: await digest(env.DIGEST_KEY, read.value)});
  }
  return results;
}

async function write(env, method, path, body) {
  try {
    const response = await fetch(api + path, {
      method,
      headers: {authorization: 'Bearer ' + env.TARGET_API_TOKEN, 'content-type': 'application/json'},
      body: JSON.stringify(body),
      // The Workers runtime supports only follow and manual. With manual, a redirect is a non-2xx response: a failure.
      redirect: 'manual',
    });
    const payload = await response.json().catch(() => null);
    if (response.ok && payload?.success) return {ok: true};
    const codes = Array.isArray(payload?.errors) ? payload.errors.map(error => Number(error?.code)).filter(Number.isFinite) : [];
    return {ok: false, httpStatus: response.status, codes};
  } catch {
    return {ok: false, httpStatus: 0, codes: []};
  }
}

async function relay(env, list, existing) {
  const rows = catalog(env);
  const base = '/accounts/' + encodeURIComponent(env.TARGET_ACCOUNT_ID) + '/secrets_store/stores/' +
    encodeURIComponent(env.TARGET_STORE_ID) + '/secrets';
  const results = [];
  for (const name of list) {
    const row = rows.get(name);
    const read = await readValue(env, row);
    if (read.status) {
      results.push({name, status: read.status});
      continue;
    }
    const meta = {scopes: row.scopes, comment: row.comment};
    const id = typeof existing[name] === 'string' ? existing[name] : undefined;
    const outcome = id
      ? await write(env, 'PATCH', base + '/' + encodeURIComponent(id), {value: read.value, ...meta})
      : await write(env, 'POST', base, [{name, value: read.value, ...meta}]);
    const digestHex = await digest(env.DIGEST_KEY, read.value);
    results.push(outcome.ok
      ? {name, status: id ? 'updated' : 'created', digest: digestHex}
      : {name, status: 'failed', httpStatus: outcome.httpStatus, codes: outcome.codes});
  }
  return results;
}

export default {
  async fetch(request, env) {
    const {pathname} = new URL(request.url);
    if (request.method !== 'POST' || (pathname !== '/relay' && pathname !== '/digests')) return json({error: 'not_found'}, 404);
    if (!authorized(request, env)) return json({error: 'unauthorized'}, 401);
    if (typeof env.DIGEST_KEY !== 'string' || env.DIGEST_KEY.length < 32) return json({error: 'not_configured'}, 503);
    const input = await names(request);
    if (!input) return json({error: 'bad_request', maxBatch}, 400);
    if (pathname === '/digests') return json({results: await digests(env, input.names)});
    if (!/^[a-f0-9]{32}$/i.test(env.TARGET_ACCOUNT_ID ?? '') || !env.TARGET_STORE_ID || !env.TARGET_API_TOKEN) {
      return json({error: 'not_configured'}, 503);
    }
    return json({results: await relay(env, input.names, input.existing)});
  },
};
