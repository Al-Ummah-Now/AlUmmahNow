/**
 * Bounded retry + diagnostics for navigating to the OpenAuth sign-in page.
 * Pure and dependency-free so scripts/qa/__tests__/seed-signin-retry.test.ts
 * runs it under plain Node (`pnpm test:scripts`).
 */

export const SIGN_IN_MAX_ATTEMPTS = 3;
export const SIGN_IN_BACKOFF_BASE_MS = 2_000;
export const SIGN_IN_FORM_TIMEOUT_MS = 10_000;
export const PAGE_SNIPPET_MAX_CHARS = 300;
export const SIGN_IN_EMAIL_SELECTOR = 'input[name="email"]';

export interface SignInNavResponse {
  ok(): boolean;
  status(): number;
}

export interface SignInNavPage {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<SignInNavResponse | null>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  url(): string;
  locator(selector: string): { innerText(options?: { timeout?: number }): Promise<string> };
  content(): Promise<string>;
}

export interface SignInNavLogger {
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface NavigateToSignInOptions {
  timeout?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  formTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log: SignInNavLogger;
}

/** Redacts OAuth secrets/codes/nonces in query strings before logging a landed URL. */
export function sanitizeAuthUrl(rawUrl: string): string {
  return rawUrl.replace(/([?&](?:code|state|code_challenge|code_verifier|token)=)[^&]+/gi, '$1…');
}

/** Captures a compact single-line snippet of the start of the landed page for failure logs. */
export async function readPageStart(page: Pick<SignInNavPage, 'locator' | 'content'>, maxChars = PAGE_SNIPPET_MAX_CHARS): Promise<string> {
  try {
    const text = await page.locator('body').innerText({ timeout: 2_000 });
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed.length > 0) return collapsed.slice(0, maxChars);
  } catch {
    // Fall back to raw HTML when body text is unavailable (e.g. blank or non-HTML error page)
  }
  try {
    const html = await page.content();
    return html.replace(/\s+/g, ' ').trim().slice(0, maxChars);
  } catch {
    return '';
  }
}

/**
 * Navigates to `loginUrl` (falling back to `fallbackUrl` on 404), checks `res.ok()`
 * and that `input[name="email"]` becomes visible, logs the landed URL, HTTP status
 * and start of the page on failure, and retries with bounded exponential backoff.
 */
export async function navigateToSignIn(
  page: SignInNavPage,
  urls: { loginUrl: string; fallbackUrl: string },
  options: NavigateToSignInOptions,
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? SIGN_IN_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? SIGN_IN_BACKOFF_BASE_MS;
  const formTimeoutMs = options.formTimeoutMs ?? SIGN_IN_FORM_TIMEOUT_MS;
  const sleepFn = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastDiagnostic = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let status: number | null = null;
    let failureReason = '';
    try {
      let res = await page.goto(urls.loginUrl, { waitUntil: 'domcontentloaded', timeout: options.timeout });
      if (res?.status() === 404) {
        res = await page.goto(urls.fallbackUrl, { waitUntil: 'domcontentloaded', timeout: options.timeout });
      }
      status = res?.status() ?? null;
      if (!res || !res.ok()) {
        failureReason = `HTTP ${status ?? 'no response'}`;
      } else {
        try {
          await page.waitForSelector(SIGN_IN_EMAIL_SELECTOR, { timeout: formTimeoutMs });
          return;
        } catch {
          failureReason = 'sign-in email input not visible';
        }
      }
    } catch (error) {
      failureReason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    }

    const landedUrl = sanitizeAuthUrl(page.url());
    const pageStart = await readPageStart(page);
    const details = { attempt, maxAttempts, status, url: landedUrl, reason: failureReason, pageStart };
    lastDiagnostic = `reason=${failureReason}, status=${status ?? 'none'}, url=${landedUrl}, page=${JSON.stringify(pageStart)}`;
    if (attempt < maxAttempts) {
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      options.log.warn('Sign-in navigation failed; retrying', { ...details, retryInMs: delayMs });
      await sleepFn(delayMs);
    } else {
      options.log.error('Sign-in navigation failed after retries', details);
    }
  }
  throw new Error(`Failed to open sign-in page after ${maxAttempts} attempt(s): ${lastDiagnostic}`);
}
