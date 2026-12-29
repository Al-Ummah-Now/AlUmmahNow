import type { ErrorReporterEnv, ServerErrorDetails } from '@al-ummah/shared-types';

/** Send a server-side failure to the Errors page using the Worker's request context. */
export async function reportAdminServerError(error: unknown, details: ServerErrorDetails): Promise<void> {
  try {
    const [{ getCloudflareContext }, { reportServerError }] = await Promise.all([
      import('@opennextjs/cloudflare'),
      // The subpath, not the package: a dynamic import of the whole index bundles all of it again
      import('@al-ummah/shared-types/error-reporting'),
    ]);
    const { env, ctx } = await getCloudflareContext({ async: true });
    reportServerError('admin-web', env as ErrorReporterEnv, ctx, error, { ...details, release: process.env.NEXT_PUBLIC_RELEASE });
  } catch {
    // Outside Workers or reporting unavailable: keep rendering the section's error state.
  }
}
