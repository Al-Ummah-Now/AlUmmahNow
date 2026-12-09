/**
 * Sanitized navigation-hop formatting for release sign-in diagnostics (#1655).
 * Never includes query parameters or fragments (OAuth codes, state, emails).
 */

/** Strips query string and hash from a URL so diagnostics never leak codes or state. */
export function safeUrlPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

/** One navigation hop with elapsed seconds from start, e.g. `1.4s GET https://admin.stage.../api/callback`. */
export function formatNavHop(elapsedMs: number, method: string, rawUrl: string): string {
  const secs = (Math.max(0, elapsedMs) / 1000).toFixed(1);
  return `${secs}s ${method.toUpperCase()} ${safeUrlPath(rawUrl)}`;
}

/**
 * Attaches the sanitized navigation chain to a sign-in failure while preserving
 * timeout classification (`isTimeout` in provider-rules.ts).
 */
export function withNavChain(label: string, currentUrl: string, hops: readonly string[], error: unknown): Error {
  const firstLine = error instanceof Error ? error.message.split('\n')[0] : String(error);
  const chain = hops.length > 0 ? hops.join(' -> ') : '(none)';
  const out = new Error(`${label} (now ${safeUrlPath(currentUrl)}). Chain: ${chain}\n${firstLine}`);
  if (error instanceof Error && error.name) out.name = error.name;
  return out;
}
