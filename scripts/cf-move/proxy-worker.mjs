// Temporary internal-API proxy Worker for the Cloudflare account move.
//
// cf-move deploys this module for one step and deletes it when the step ends. It is bound to the environment's
// internal API key in the Secrets Store, so the key never leaves Cloudflare and never reaches the runner. It
// forwards only the allowlisted internal calls the freeze needs (comms counter drain, Admin Errors report)
// and adds the X-API-Key header itself. Responses carry the upstream status and JSON body only. Nothing logs.
// A rule that names a service binding is sent to that Worker directly, so the call does not depend on the public
// hostname (it stops answering when a registrar move takes the source zone off the edge).

const encoder = new TextEncoder();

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

function allowed(env, url, method) {
  const rules = JSON.parse(env.PROXY_ALLOW ?? '[]');
  return rules.find(rule => rule.host === url.host && rule.methods.includes(method) && new RegExp(rule.path).test(url.pathname) && !url.search);
}

export default {
  async fetch(request, env) {
    const expected = env.RELAY_AUTH;
    if (typeof expected !== 'string' || expected.length < 32 ||
        !sameText(request.headers.get('authorization') ?? '', 'Bearer ' + expected)) return json({error: 'unauthorized'}, 401);
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/forward') return json({error: 'not found'}, 404);
    let input;
    try {
      input = await request.json();
    } catch {
      return json({error: 'bad request'}, 400);
    }
    let url;
    try {
      url = new URL(input.url);
    } catch {
      return json({error: 'bad request'}, 400);
    }
    const method = String(input.method ?? 'GET');
    const rule = url.protocol === 'https:' ? allowed(env, url, method) : undefined;
    if (!rule) return json({error: 'forbidden'}, 403);
    let key;
    try {
      key = await env.INTERNAL_KEY.get();
    } catch {
      return json({error: 'key unavailable'}, 502);
    }
    const headers = {'X-API-Key': key};
    if (typeof input.body === 'string') headers['Content-Type'] = 'application/json';
    const bound = rule.service ? env[rule.service] : undefined;
    const init = {method, headers, body: typeof input.body === 'string' ? input.body : undefined, redirect: 'manual'};
    const upstream = bound ? await bound.fetch(url.href, init) : await fetch(url, init);
    const text = await upstream.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return json({status: upstream.status, body});
  },
};
