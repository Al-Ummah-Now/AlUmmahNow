import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  navigateToSignIn,
  sanitizeAuthUrl,
  type SignInNavLogger,
  type SignInNavPage,
  type SignInNavResponse,
} from '../../../apps/web/e2e/seed/seed-signin-retry.ts';

const URLS = {
  loginUrl: 'https://videos.stage.alummahnow.net/api/auth/login?locale=en',
  fallbackUrl: 'https://auth.stage.alummahnow.net/authorize?client_id=test&redirect_uri=https%3A%2F%2Fvideos.stage.alummahnow.net%2Fapi%2Fcallback&response_type=code',
};

interface MockStep {
  goto?: () => Promise<SignInNavResponse | null>;
  landedUrl?: string;
  bodyText?: string;
  html?: string;
  hasEmailInput?: boolean;
}

function makeMockPage(steps: MockStep[]) {
  const visited: string[] = [];
  let current: MockStep = steps[0] ?? {};
  let index = 0;

  const page: SignInNavPage = {
    async goto(url: string) {
      visited.push(url);
      current = steps[Math.min(index, steps.length - 1)] ?? {};
      index++;
      if (current.goto) return current.goto();
      return { ok: () => true, status: () => 200 };
    },
    async waitForSelector() {
      if (current.hasEmailInput === false) throw new Error('Timeout 10000ms exceeded');
      return {};
    },
    url() {
      return current.landedUrl ?? 'https://auth.stage.alummahnow.net/password/authorize?auth_flow=abc&lang=en';
    },
    locator() {
      return {
        async innerText() {
          if (current.bodyText === undefined) throw new Error('no body');
          return current.bodyText;
        },
      };
    },
    async content() {
      return current.html ?? '<html><body>fallback html</body></html>';
    },
  };

  return { page, visited };
}

function makeMockLogger() {
  const warns: Array<{ message: string; data: unknown }> = [];
  const errors: Array<{ message: string; data: unknown }> = [];
  const log: SignInNavLogger = {
    warn(message, data) {
      warns.push({ message, data });
    },
    error(message, data) {
      errors.push({ message, data });
    },
  };
  return { log, warns, errors };
}

describe('seed sign-in navigation retry and diagnostics', () => {
  it('sanitizes OAuth secrets and nonces from logged URLs while keeping safe params', () => {
    assert.equal(
      sanitizeAuthUrl('https://auth.stage.alummahnow.net/authorize?state=secret123&code=abc&code_challenge=xyz&lang=en&auth_flow=flow1'),
      'https://auth.stage.alummahnow.net/authorize?state=…&code=…&code_challenge=…&lang=en&auth_flow=flow1',
    );
  });

  it('succeeds on the first attempt when HTTP is OK and email input is present', async () => {
    const { page, visited } = makeMockPage([{ hasEmailInput: true }]);
    const { log, warns, errors } = makeMockLogger();
    const sleeps: number[] = [];

    await navigateToSignIn(page, URLS, { log, sleep: async (ms) => { sleeps.push(ms); } });

    assert.deepEqual(visited, [URLS.loginUrl]);
    assert.deepEqual(sleeps, []);
    assert.equal(warns.length, 0);
    assert.equal(errors.length, 0);
  });

  it('falls back to the direct authorize URL when /api/auth/login returns 404', async () => {
    const { page, visited } = makeMockPage([
      { goto: async () => ({ ok: () => false, status: () => 404 }) },
      { goto: async () => ({ ok: () => true, status: () => 200 }), hasEmailInput: true },
    ]);
    const { log, warns, errors } = makeMockLogger();

    await navigateToSignIn(page, URLS, { log, sleep: async () => {} });

    assert.deepEqual(visited, [URLS.loginUrl, URLS.fallbackUrl]);
    assert.equal(warns.length, 0);
    assert.equal(errors.length, 0);
  });

  it('retries with backoff on non-OK HTTP status and logs URL, status and page start', async () => {
    const { page } = makeMockPage([
      {
        goto: async () => ({ ok: () => false, status: () => 503 }),
        landedUrl: 'https://videos.stage.alummahnow.net/api/auth/login?locale=en',
        bodyText: 'Service Temporarily Unavailable\nTry again shortly.',
      },
      {
        goto: async () => ({ ok: () => true, status: () => 200 }),
        hasEmailInput: true,
      },
    ]);
    const { log, warns, errors } = makeMockLogger();
    const sleeps: number[] = [];

    await navigateToSignIn(page, URLS, { log, baseDelayMs: 2000, sleep: async (ms) => { sleeps.push(ms); } });

    assert.deepEqual(sleeps, [2000]);
    assert.equal(errors.length, 0);
    assert.equal(warns.length, 1);
    assert.deepEqual(warns[0].data, {
      attempt: 1,
      maxAttempts: 3,
      status: 503,
      url: 'https://videos.stage.alummahnow.net/api/auth/login?locale=en',
      reason: 'HTTP 503',
      pageStart: 'Service Temporarily Unavailable Try again shortly.',
      retryInMs: 2000,
    });
  });

  it('retries when HTTP 200 lands on a page without the email input and throws after 3 tries', async () => {
    const { page } = makeMockPage([
      {
        goto: async () => ({ ok: () => true, status: () => 200 }),
        landedUrl: 'https://auth.stage.alummahnow.net/restart?state=leakme&lang=en',
        bodyText: 'Start sign-in again Your sign-in session expired.',
        hasEmailInput: false,
      },
      {
        goto: async () => ({ ok: () => false, status: () => 502 }),
        landedUrl: 'https://auth.stage.alummahnow.net/authorize?state=leak2',
        html: '<html><body><h1>502 Bad Gateway</h1></body></html>',
      },
      {
        goto: async () => { throw new Error('net::ERR_CONNECTION_RESET'); },
        landedUrl: 'about:blank',
        bodyText: '',
        html: '<html></html>',
      },
    ]);
    const { log, warns, errors } = makeMockLogger();
    const sleeps: number[] = [];

    await assert.rejects(
      () => navigateToSignIn(page, URLS, { log, baseDelayMs: 1000, sleep: async (ms) => { sleeps.push(ms); } }),
      /Failed to open sign-in page after 3 attempt\(s\): reason=net::ERR_CONNECTION_RESET, status=none, url=about:blank/,
    );

    assert.deepEqual(sleeps, [1000, 2000]);
    assert.equal(warns.length, 2);
    assert.equal((warns[0].data as { status: number; url: string }).status, 200);
    assert.equal((warns[0].data as { url: string }).url, 'https://auth.stage.alummahnow.net/restart?state=…&lang=en');
    assert.equal((warns[1].data as { status: number; pageStart: string }).status, 502);
    assert.match((warns[1].data as { pageStart: string }).pageStart, /502 Bad Gateway/);
    assert.equal(errors.length, 1);
  });
});
