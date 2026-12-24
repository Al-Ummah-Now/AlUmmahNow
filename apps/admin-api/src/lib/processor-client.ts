/** The processor's internal routes, over the PROCESSOR service binding (X-API-Key = INTERNAL_API_KEY). */
import type { AdminBindings } from '../base/types';

export class ProcessorError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function callProcessor<T>(env: AdminBindings, path: string, method = 'GET', send?: unknown): Promise<{ status: number; body: T }> {
  const binding = env.INTERNAL_API_KEY;
  const key = typeof binding === 'string' ? binding : await binding?.get();
  if (!key) throw new ProcessorError(500, 'INTERNAL_API_KEY is not configured');
  if (!env.PROCESSOR) throw new ProcessorError(503, 'The PROCESSOR service binding is not configured');
  const res = await env.PROCESSOR.fetch(`https://processor.internal${path}`, {
    method,
    headers: { 'X-API-Key': key, ...(send === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(send === undefined ? {} : { body: JSON.stringify(send) }),
  });
  const body = (await res.json().catch(() => null)) as T;
  if (!res.ok && res.status !== 404) throw new ProcessorError(res.status >= 500 ? 502 : res.status, `processor answered ${res.status}`);
  return { status: res.status, body };
}
