/**
 * Sanitized navigation-hop formatting and retry/slowness helpers for release
 * sign-in diagnostics (#1655). Never includes query parameters or fragments
 * (OAuth codes, state, emails). Zero imports so both Playwright and plain
 * `node --test` can load it directly.
 */

/** Matches the same timeout messages as `isTimeout` in `provider-rules.ts`. */
const TIMEOUT_RE = /Timeout:? \d+ ?ms exceeded|timed out/i;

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
 * Formats a warning when leaving Auth succeeded slowly (> `slowMs`), so stage
 * slowness stays visible in release logs even when a test passes (#1655).
 * Returns null when within threshold.
 */
export function formatSlowLeaveWarning(
  label: string,
  elapsedMs: number,
  currentUrl: string,
  hops: readonly string[],
  slowMs = 15_000,
): string | null {
  if (elapsedMs <= slowMs) return null;
  const secs = (elapsedMs / 1000).toFixed(1);
  const chain = hops.length > 0 ? hops.join(' -> ') : '(none)';
  return `[release-auth] ${label} in ${secs}s (now ${safeUrlPath(currentUrl)}). Chain: ${chain}`;
}

/**
 * Whether `submitEmailCode` may retry submitting the same one-time code.
 * Never re-submits once a POST navigation has already been sent in this attempt:
 * re-submitting a consumed one-time code turns slowness into a misleading
 * invalid-code error (#1655).
 */
export function canRetryEmailCode(input: {
  attempt: number;
  maxAttempts: number;
  codeVisible: boolean;
  postSent: boolean;
}): boolean {
  return input.attempt < input.maxAttempts && input.codeVisible && !input.postSent;
}

/**
 * Attaches the sanitized navigation chain to a sign-in failure while preserving
 * timeout classification (`isTimeout` in provider-rules.ts). Real Playwright
 * `expect.poll` timeouts throw `name: "Error"` with `"Timeout ...ms exceeded"`
 * on a later line, so inspect the full original error before truncating.
 */
export function withNavChain(label: string, currentUrl: string, hops: readonly string[], error: unknown): Error {
  const fullMessage = error instanceof Error ? error.message : String(error);
  const lines = fullMessage.split('\n');
  const firstLine = lines[0] ?? '';
  const timeoutLine = lines.slice(1).find((line) => TIMEOUT_RE.test(line))?.trim();
  const timedOut = (error instanceof Error && error.name === 'TimeoutError') || TIMEOUT_RE.test(fullMessage);
  const detail = timeoutLine ? `${firstLine}\n${timeoutLine}` : firstLine;
  const chain = hops.length > 0 ? hops.join(' -> ') : '(none)';
  const out = new Error(`${label} (now ${safeUrlPath(currentUrl)}). Chain: ${chain}\n${detail}`);
  if (timedOut) {
    out.name = 'TimeoutError';
  } else if (error instanceof Error && error.name) {
    out.name = error.name;
  }
  return out;
}
