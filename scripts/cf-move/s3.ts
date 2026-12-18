import { createHash, createHmac } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Transform, type Readable } from 'node:stream';
import { sleep } from './cloudflare.ts';

// Minimal R2 S3 client (SigV4, path-style, unsigned payload). Credentials stay in this process: they are never
// logged, never written to disk and never part of an error message.

export type S3Credentials = { accessKeyId: string; secretAccessKey: string };
export type S3Object = { key: string; size: number; lastModified: string; etag: string };

export function r2Endpoint(account: string, jurisdiction?: string) {
  if (!/^[a-f0-9]{32}$/i.test(account)) throw new Error('Expected a 32-character Cloudflare account ID');
  const suffix = jurisdiction && jurisdiction !== 'default' ? '.' + jurisdiction : '';
  return `https://${account}${suffix}.r2.cloudflarestorage.com`;
}

/** Cloudflare documents an R2-capable API token as S3 credentials: key = token id, secret = SHA-256 hex of the value. */
export function deriveS3(token: {id: string; value: string}): S3Credentials {
  if (!token.id || !token.value) throw new Error('Cannot derive S3 credentials without a token id and value');
  return {accessKeyId: token.id, secretAccessKey: createHash('sha256').update(token.value).digest('hex')};
}

const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const hex = (data: string) => createHash('sha256').update(data).digest('hex');

function unescapeXml(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const named: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()];
    return String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10));
  });
}
const tag = (xml: string, name: string) => {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? unescapeXml(match[1]) : undefined;
};

export class S3Error extends Error {
  readonly status: number;
  readonly code?: string;
  readonly operation: string;
  constructor(status: number, operation: string, code?: string, detail?: string) {
    super(`R2 ${operation} failed (HTTP ${status}${code ? ', ' + code : ''}${detail ? ': ' + detail.slice(0, 200) : ''})`);
    this.status = status;
    this.code = code;
    this.operation = operation;
  }
}

/** Network errors, 429 and 5xx are worth a quick retry. 501 (not implemented) and other 4xx answer the same way every time. */
export function transient(error: unknown) {
  if (!(error instanceof S3Error)) return true;
  return error.status === 429 || (error.status >= 500 && error.status !== 501);
}
const retryable = (status: number) => status === 429 || (status >= 500 && status !== 501);

export class S3 {
  readonly endpoint: string;
  private credentials: S3Credentials;
  private request: typeof fetch;
  private delay: typeof sleep;

  constructor(endpoint: string, credentials: S3Credentials, request = fetch, delay = sleep) {
    if (!credentials.accessKeyId || !credentials.secretAccessKey) throw new Error('Missing R2 S3 credentials');
    this.endpoint = endpoint.replace(/\/$/, '');
    this.credentials = credentials;
    this.request = request;
    this.delay = delay;
  }

  private sign(method: string, path: string, query: Record<string, string>, now: Date) {
    const host = new URL(this.endpoint).host;
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = amzDate.slice(0, 8);
    const canonicalQuery = Object.keys(query).sort().map(key => encode(key) + '=' + encode(query[key])).join('&');
    const headers = {host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amzDate};
    const signed = Object.keys(headers).sort();
    const canonical = [method, path, canonicalQuery,
      signed.map(name => name + ':' + headers[name as keyof typeof headers] + '\n').join(''), signed.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
    const scope = `${day}/auto/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonical)].join('\n');
    const key = hmac(hmac(hmac(hmac('AWS4' + this.credentials.secretAccessKey, day), 'auto'), 's3'), 'aws4_request');
    const signature = createHmac('sha256', key).update(toSign).digest('hex');
    return {
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.credentials.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
    };
  }

  /** Sends one request. Idempotent reads retry on 429, 5xx and network errors. */
  async send(method: 'GET' | 'PUT' | 'DELETE' | 'HEAD', bucket: string, key = '', options: {
    query?: Record<string, string>; body?: Uint8Array | string; headers?: Record<string, string>; accept?: number[];
    /** Called before each retry: the request is still alive, so a progress watchdog should not count it as stalled. */
    onRetry?: () => void;
  } = {}) {
    const path = '/' + encode(bucket) + (key ? '/' + key.split('/').map(encode).join('/') : '');
    const query = options.query ?? {};
    const operation = method + ' ' + bucket + (key ? '/…' : '');
    for (let attempt = 0; ; attempt++) {
      // URLSearchParams encodes spaces as '+'; S3 signs %20.
      const target = this.endpoint + path + (Object.keys(query).length
        ? '?' + Object.keys(query).sort().map(name => encode(name) + '=' + encode(query[name])).join('&') : '');
      let response: Response;
      try {
        response = await this.request(target, {
          method, body: options.body, redirect: 'error', signal: AbortSignal.timeout(300_000),
          headers: {...options.headers, ...this.sign(method, path, query, new Date())},
        });
      } catch {
        if (attempt === 4) throw new Error(`R2 ${operation} failed while connecting`);
        options.onRetry?.();
        await this.delay(500 * 2 ** attempt);
        continue;
      }
      if (retryable(response.status) && attempt < 4) {
        await response.body?.cancel();
        options.onRetry?.();
        await this.delay(500 * 2 ** attempt);
        continue;
      }
      if (response.ok || options.accept?.includes(response.status)) return response;
      const text = await response.text().catch(() => '');
      throw new S3Error(response.status, operation, tag(text, 'Code'), tag(text, 'Message'));
    }
  }

  /** Lists keys a page (1000) at a time; `onPage` is called after each page, for progress watchdogs. */
  async list(bucket: string, prefix = '', limit = Infinity, onPage: () => void = () => {}): Promise<S3Object[]> {
    const objects: S3Object[] = [];
    let token: string | undefined;
    do {
      const query: Record<string, string> = {'list-type': '2', 'max-keys': String(Math.min(1000, limit - objects.length))};
      if (prefix) query.prefix = prefix;
      if (token) query['continuation-token'] = token;
      const xml = await (await this.send('GET', bucket, '', {query, onRetry: onPage})).text();
      for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        objects.push({
          key: tag(match[1], 'Key') ?? '', size: Number(tag(match[1], 'Size') ?? 0),
          lastModified: tag(match[1], 'LastModified') ?? '', etag: (tag(match[1], 'ETag') ?? '').replaceAll('"', ''),
        });
      }
      onPage();
      token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : undefined;
    } while (token && objects.length < limit);
    return objects;
  }

  async get(bucket: string, key: string) {
    const response = await this.send('GET', bucket, key, {accept: [404]});
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    return {body: Buffer.from(await response.arrayBuffer()), etag: (response.headers.get('etag') ?? '').replaceAll('"', '')};
  }

  /**
   * One request over node:http(s), which never decodes the body: a stored `Content-Encoding: gzip` object comes back as
   * the stored bytes (fetch would decompress it). Reads retry on 429, 5xx and network errors.
   */
  async raw(method: 'GET' | 'PUT', bucket: string, key: string, options: {headers?: Record<string, string>; body?: Readable} = {}) {
    const path = '/' + encode(bucket) + '/' + key.split('/').map(encode).join('/');
    const operation = method + ' ' + bucket + '/…';
    const url = new URL(this.endpoint + path);
    for (let attempt = 0; ; attempt++) {
      let response: IncomingMessage;
      try {
        response = await new Promise<IncomingMessage>((resolve, reject) => {
          const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
          const req = send(url, {method, timeout: 300_000,
            headers: {...options.headers, ...this.sign(method, path, {}, new Date())}}, resolve);
          req.on('error', reject);
          req.on('timeout', () => req.destroy(new Error('timeout')));
          if (options.body) options.body.on('error', error => req.destroy(error)).pipe(req);
          else req.end();
        });
      } catch {
        if (method !== 'GET' || attempt === 2) throw new Error(`R2 ${operation} failed while connecting`);
        await this.delay(500 * 2 ** attempt);
        continue;
      }
      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 300) return response;
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);
      if (method === 'GET' && retryable(status) && attempt < 2) {
        await this.delay(500 * 2 ** attempt);
        continue;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      throw new S3Error(status, operation, tag(text, 'Code'), tag(text, 'Message'));
    }
  }

  /** Streams an object's stored bytes through SHA-256 without buffering or decoding it. */
  async sha256(bucket: string, key: string) {
    const response = await this.raw('GET', bucket, key);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of response) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    return {sha256: hash.digest('hex'), size};
  }

  /**
   * Copies one object byte for byte to another client's bucket of the same name, streaming, with its stored
   * Content-Type, Content-Encoding, Content-Disposition, Content-Language, Cache-Control, Expires and x-amz-meta-*
   * headers. `onBytes` reports each streamed chunk (progress for the stall watchdog). Network errors, 429 and 5xx
   * are retried twice within a few seconds; 501 and other 4xx fail at once, because they answer the same every time.
   */
  async copyTo(target: S3, bucket: string, key: string, onBytes: (bytes: number) => void = () => {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.raw('GET', bucket, key);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value !== 'string') continue;
          if (['content-type', 'content-encoding', 'content-disposition', 'content-language', 'cache-control', 'expires', 'content-length']
            .includes(name) || name.startsWith('x-amz-meta-')) headers[name] = value;
        }
        if (!headers['content-length']) {
          response.resume();
          throw new S3Error(502, 'GET ' + bucket + '/…', 'NoContentLength');
        }
        const counted = new Transform({transform(chunk: Buffer, _encoding, done) {
          onBytes(chunk.length);
          done(null, chunk);
        }});
        response.on('error', error => counted.destroy(error));
        const written = await target.raw('PUT', bucket, key, {headers, body: response.pipe(counted)});
        written.resume();
        return Number(headers['content-length']);
      } catch (error) {
        if (attempt === 2 || !transient(error)) throw error;
        await this.delay(500 * 2 ** attempt);
      }
    }
  }

  /** Returns the new ETag, or undefined when a conditional header failed (HTTP 412). */
  async put(bucket: string, key: string, body: Uint8Array | string, headers: Record<string, string> = {}) {
    const response = await this.send('PUT', bucket, key, {body, headers, accept: [412]});
    await response.body?.cancel();
    if (response.status === 412) return undefined;
    return (response.headers.get('etag') ?? '').replaceAll('"', '');
  }

  async delete(bucket: string, key: string) {
    const response = await this.send('DELETE', bucket, key, {accept: [404]});
    await response.body?.cancel();
  }
}
