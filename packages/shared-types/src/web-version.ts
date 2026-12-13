export const UPDATE_CHECK_MS = 5 * 60_000;
export const UPDATE_SNOOZE_MS = 30 * 60_000;
export type UpdateSnooze = { version: string; until: number };

export function visibleUpdate(loaded: string, deployed: string | null, snooze: UpdateSnooze | null, now: number, needsReload = false): string | null {
  const version = deployed && deployed !== loaded ? deployed : needsReload ? loaded : null;
  if (!version || (snooze?.version === version && snooze.until > now)) return null;
  return version;
}

/** Runs on the selected build, after any OpenNext hop to a retained version. */
export function staleDeploymentResponse(request: Request, deploymentId: string | undefined): Response | null {
  const clientId = request.headers.get('x-deployment-id');
  if (!deploymentId || !clientId || clientId === deploymentId) return null;
  const headers = { 'Cache-Control': 'no-store', 'x-nextjs-deployment-id': deploymentId };
  if (request.method === 'POST' && request.headers.has('next-action')) {
    // Next may still recognize a stable action ID. Refuse it before any write
    // and let VersionSkewProvider reload through its existing recovery path.
    return new Response(null, { status: 404, headers: { ...headers, 'x-nextjs-action-not-found': '1' } });
  }
  if (request.method === 'GET') {
    // Next strips Flight headers before middleware runs. Its navigation GETs
    // still carry x-deployment-id, and a non-Flight response forces a hard load.
    return new Response(null, { status: 409, headers });
  }
  return null;
}
