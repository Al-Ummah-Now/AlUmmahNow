/**
 * Server-rendering errors → the Errors page. The reference is derived from
 * Next's digest, which is all the browser's error boundary receives, so the
 * reference the user sees finds this server event (lib/errors/boundary.ts).
 */
import { reportAdminServerError } from './lib/errors/server';
import type { Instrumentation } from 'next';

/**
 * Loads the admin's texts once for the whole server (i18n/dictionaries.server.ts says why). Next waits
 * for this before it answers the first request, in `next start` and in the Worker.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const [{ dictionaries }, { provideDictionaries }] = await Promise.all([import('./i18n/dictionaries'), import('./i18n/dictionaries.server')]);
  provideDictionaries(dictionaries);
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  try {
    const { errorRefFromDigest } = await import('@al-ummah/shared-types/error-reporting');
    const digest = err && typeof err === 'object' ? (err as { digest?: unknown }).digest : undefined;
    const header = (name: string) => {
      const value = request.headers?.[name];
      return Array.isArray(value) ? value[0] : value;
    };
    await reportAdminServerError(err, {
      ref: typeof digest === 'string' && digest ? errorRefFromDigest(digest) : undefined,
      route: context.routePath || request.path,
      method: request.method,
      status: 500,
      requestId: header('cf-ray') || header('x-request-id') || undefined,
      extra: { routerKind: context.routerKind, routeType: context.routeType, renderSource: (context as { renderSource?: string }).renderSource ?? '' },
    });
  } catch {
    // Not on Workers (next dev, build) or reporting unavailable: never make an error worse
  }
};
