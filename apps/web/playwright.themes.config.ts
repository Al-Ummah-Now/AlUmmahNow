import { defineConfig, devices } from '@playwright/test';

/**
 * Theme visibility sweep (e2e/themes): every built-in site theme x light/dark x en/ar x desktop/phone,
 * against a local production server and a local mock API (e2e/themes/mock-server.mjs): no QA, no network.
 * The session is a local cookie, never a real account.
 *
 *   pnpm --filter web exec playwright test -c playwright.themes.config.ts
 *   THEMES_BASE_URL=http://localhost:3157 ... to reuse a running production server
 */
const port = Number(process.env.THEMES_PORT || 3157);
const baseURL = process.env.THEMES_BASE_URL || `http://localhost:${port}`;
const mockPort = Number(process.env.MOCK_API_PORT || 3158);
export const MOCK_API = `http://127.0.0.1:${mockPort}`;

/** The same build as production serves it (NEXTJS_ENV): what only production shows (store-links.spec.ts) */
const productionPort = Number(process.env.THEMES_PRODUCTION_PORT || 3159);
export const PRODUCTION_URL = `http://localhost:${productionPort}`;

/** Uploads on very slow and broken internet */
const SLOW_LINE = /slow-uploads\.spec\.ts/;

const siteEnv = { API_URL: MOCK_API, NEXT_PUBLIC_API_URL: MOCK_API, WWW_URL: 'https://www.example.test', AUTH_PROFILE_URL: 'https://profile.auth.example.test', WEBSOCKET_URL: `${MOCK_API.replace('http', 'ws')}/ws`, NEXT_PUBLIC_WEBSOCKET_URL: `${MOCK_API.replace('http', 'ws')}/ws` };

export default defineConfig({
  testDir: './e2e/themes',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: process.env.CI ? 2 : 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  outputDir: 'test-results-themes',
  // Colours are measured at rest: reduced motion here, and the harness also turns animations off while it measures
  use: { baseURL, trace: 'retain-on-failure', screenshot: 'off', deviceScaleFactor: 1, contextOptions: { reducedMotion: 'reduce' } },
  projects: [
    { name: 'desktop', testIgnore: SLOW_LINE, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // The same browser as desktop, in a job of its own: these tests last minutes
    { name: 'slow-line', testMatch: SLOW_LINE, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
    // The header's controls and the letters in text inputs are measured in Safari's engine too (its fonts and widths differ), and that a page stays still
    { name: 'phone-webkit', testMatch: /(header-(phone|text)|text-input-marks|steady-taps|live-page-steady|home-late|late-space|notice-clear|missing-pictures|editor-steady|caption-upload|channel-name-words|vertical-frame|store-links|shorts-tab|home-shorts|shorts-bar|short-player|direct-ads)\.spec\.ts/, use: { ...devices['iPhone 14'] } },
    { name: 'firefox', testMatch: /(store-links|home-shorts|short-player)\.spec\.ts/, use: { ...devices['Desktop Firefox'], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: [
    {
      command: 'node e2e/themes/mock-server.mjs',
      url: `${MOCK_API}/api/profile`,
      reuseExistingServer: !process.env.CI,
      env: { MOCK_API_PORT: String(mockPort), THEMES_ORIGIN: new URL(baseURL).origin, THEMES_PRODUCTION_ORIGIN: PRODUCTION_URL },
      stdout: 'ignore',
      stderr: 'pipe',
    },
    ...(process.env.THEMES_BASE_URL ? [] : [{
        command: `pnpm run build && pnpm run start -p ${port}`,
        url: `${baseURL}/en`,
        reuseExistingServer: !process.env.CI,
        timeout: 300_000,
        env: siteEnv,
        stdout: 'ignore' as const,
        stderr: 'pipe' as const,
      }]),
    {
      // After the other server: they share its build
      command: `until curl -sf -o /dev/null ${baseURL}/en; do sleep 1; done; pnpm run start -p ${productionPort}`,
      url: `${PRODUCTION_URL}/en`,
      reuseExistingServer: !process.env.CI,
      timeout: 330_000,
      env: { ...siteEnv, NEXTJS_ENV: 'production' },
      stdout: 'ignore' as const,
      stderr: 'pipe' as const,
    },
  ],
});
