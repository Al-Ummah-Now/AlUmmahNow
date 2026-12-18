const api = 'https://api.cloudflare.com/client/v4';
export const segment = encodeURIComponent;
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Envelope<T> = {
  success: boolean;
  result: T;
  errors?: { code?: number; message?: string }[];
  result_info?: { cursor?: string; cursors?: { after?: string }; total_pages?: number; total_count?: number; count?: number; per_page?: number };
};
type Query = Record<string, string | number>;

/**
 * Cloudflare's own message for a failed write that creates or configures infrastructure (for example why a create
 * was malformed). Reads never show it, nor do writes that carry secrets, tokens or stored values.
 */
const describedWrites = /\/(d1\/database|queues(\/[^/]+)?|r2\/buckets(\/[^/]+(\/(cors|lifecycle|lock))?)?|storage\/kv\/namespaces|challenges\/widgets|dns_records|pagerules|rulesets\/phases\/[^/]+\/entrypoint|zones)$/;
function errorDetail(method: string, path: string, payload: Envelope<unknown> | null) {
  // Access names its refusals (access.api.error.not_enabled, for an account without a Zero Trust organization).
  // A failed Access read shows that identifier and nothing else of the message.
  if (method === 'GET' && /\/access\/[a-z_]+$/.test(path)) {
    return [...new Set((payload?.errors ?? []).flatMap(error => String(error.message ?? '').match(/access\.api\.error\.[a-z_]+/g) ?? []))].join(', ');
  }
  // A refused analytics query says why in errors[].message (a span too long, a field the dataset lacks)
  if (path === '/graphql') return (payload?.errors ?? []).map(error => String(error.message ?? '')).join('; ').replace(/[\r\n]+/g, ' ').slice(0, 200);
  if (method === 'GET' || !describedWrites.test(path)) return '';
  return (payload?.errors ?? []).map(error => String(error.message ?? '')).join('; ').replace(/[\r\n]+/g, ' ').slice(0, 200);
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, codes: (number | undefined)[], operation: string, detail = '') {
    super(`${operation} failed (HTTP ${status}${codes.length ? `, Cloudflare codes ${codes.join(',')}` : ''})${detail ? ': ' + detail : ''}`);
    this.status = status;
  }
}

export class Cloudflare {
  readonly account: string;

  readonly id: string;
  private token: string;
  private request: typeof fetch;
  private delay: typeof sleep;
  private readOnly: boolean;

  constructor(id: string, token: string, request = fetch, delay = sleep, readOnly = false) {
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Expected a 32-character Cloudflare account ID');
    if (!token) throw new Error('Missing Cloudflare API token');
    this.id = id;
    this.account = '/accounts/' + id;
    this.token = token;
    this.request = request;
    this.delay = delay;
    this.readOnly = readOnly;
  }

  /** Same account and transport, different token (used to verify a freshly minted token). */
  withToken(token: string, readOnly = this.readOnly) {
    return new Cloudflare(this.id, token, this.request, this.delay, readOnly);
  }

  async call<T>(method: string, path: string, body?: unknown, query: Query = {}, headers: HeadersInit = {}) {
    const analyticsQuery = method === 'POST' && path === '/graphql' &&
      typeof body === 'object' && body !== null && 'query' in body &&
      typeof body.query === 'string' && /^query\b/.test(body.query.trim());
    if (this.readOnly && method !== 'GET' && !analyticsQuery) {
      throw new Error('Source inventory client only permits GET and analytics queries');
    }
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Invalid Cloudflare API path');
    const url = new URL(api + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const operation = method + ' ' + path;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.request(url, {
          method, headers: {...headers, Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json'},
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error', signal: AbortSignal.timeout(45_000),
        });
      } catch {
        // PUT replaces a whole value (KV bulk, schedules), so sending it again after a lost connection is safe.
        if (attempt === 4 || (method !== 'GET' && method !== 'PUT')) throw new Error(`${operation} failed while connecting to Cloudflare`);
        await this.delay(500 * 2 ** attempt);
        continue;
      }
      if (method === 'GET' && (response.status === 429 || response.status >= 500) && attempt < 4) {
        const seconds = Number(response.headers.get('Retry-After'));
        await response.body?.cancel();
        await this.delay(Math.min(60_000, Math.max((seconds || 0) * 1000, 500 * 2 ** attempt)));
        continue;
      }
      const payload = await response.json().catch(() => null) as Envelope<T> | null;
      if (path === '/graphql' && response.ok && payload && !payload.errors?.length && 'data' in payload) {
        return { result: payload.data as T };
      }
      if (!response.ok || !payload?.success) {
        throw new ApiError(response.status, payload?.errors?.map(error => error.code) ?? [], operation, errorDetail(method, path, payload));
      }
      return payload;
    }
  }

  async kvValue(path: string) {
    if (!path.startsWith(this.account + '/storage/kv/namespaces/')) throw new Error('Invalid KV value path');
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.request(api + path, {
          headers: {Authorization: `Bearer ${this.token}`}, redirect: 'error', signal: AbortSignal.timeout(45_000),
        });
      } catch {
        // A dropped connection or timeout over tens of thousands of reads (rehearsal 46736482810 failed with a bare
        // "fetch failed" 55 minutes into a 70,950-key copy) is retried like a 5xx.
        if (attempt === 9) throw new Error('KV value read failed while connecting to Cloudflare');
        await this.delay(Math.min(60_000, 500 * 2 ** attempt));
        continue;
      }
      if (response.ok) return response.arrayBuffer();
      await response.body?.cancel();
      if (attempt === 9 || (response.status !== 429 && response.status < 500)) {
        throw new Error(`KV value read failed (HTTP ${response.status})`);
      }
      const seconds = Number(response.headers.get('Retry-After'));
      await this.delay(Math.min(60_000, Math.max((seconds || 0) * 1000, 500 * 2 ** attempt)));
    }
  }

  async get<T>(path: string, query?: Query, headers?: HeadersInit): Promise<T> {
    return (await this.call<T>('GET', path, undefined, query, headers)).result;
  }

  async optional<T>(path: string, headers?: HeadersInit): Promise<T | undefined> {
    try {
      return await this.get<T>(path, undefined, headers);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return undefined;
      throw error;
    }
  }

  async list<T>(path: string, query: Query = {}, resultKey?: string, cursorOnly = false): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 1; page <= 10_000; page++) {
      const response = await this.call<T[] | Record<string, T[]>>('GET', path, undefined, {
        ...query, ...(cursor ? {cursor} : cursorOnly ? {} : {page}),
      });
      const result = response.result;
      const rows = resultKey && !Array.isArray(result) ? result?.[resultKey] : result;
      if (!Array.isArray(rows)) throw new Error(`Unexpected list response from ${path}`);
      items.push(...rows);
      const info = 'result_info' in response ? response.result_info : undefined;
      const next: string | undefined = info?.cursor || info?.cursors?.after;
      if (next) {
        if (seen.has(next)) throw new Error(`Repeated cursor from ${path}`);
        seen.add(next);
        cursor = next;
      } else if (cursor || cursorOnly || !(page < (info?.total_pages ?? 0) || items.length < (info?.total_count ?? 0))) {
        return items;
      }
    }
    throw new Error(`Pagination limit reached for ${path}`);
  }

  async write<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, headers?: HeadersInit): Promise<T> {
    return (await this.call<T>(method, path, body, {}, headers)).result;
  }
}
