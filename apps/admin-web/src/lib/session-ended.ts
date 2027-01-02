/**
 * Has this browser's admin session ended? A server action can't say so: the middleware answers it with a redirect to
 * /login, the browser follows that to the sign-in host, and the action throws the same error as a lost network.
 */
export async function sessionEnded(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const answer = await fetchImpl(window.location.pathname, { method: 'HEAD', redirect: 'manual', cache: 'no-store' });
    return answer.type === 'opaqueredirect';
  } catch {
    // no network: nothing is known
    return false;
  }
}
