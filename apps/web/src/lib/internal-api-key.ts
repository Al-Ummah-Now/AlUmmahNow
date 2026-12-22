import { getCloudflareContext } from '@opennextjs/cloudflare';

/** The service-to-service key (X-API-Key) this Worker shows to our own APIs. Empty when it is not set. Server only. */
export async function internalApiKey(): Promise<string> {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const binding = (env as unknown as { INTERNAL_API_KEY?: string | { get(): Promise<string> } }).INTERNAL_API_KEY;
    if (typeof binding === 'string' && binding) return binding;
    if (binding && typeof binding !== 'string') return (await binding.get()) || '';
  } catch {
    // Not running on Workers (next dev): fall through to process.env
  }
  return process.env.INTERNAL_API_KEY || '';
}
