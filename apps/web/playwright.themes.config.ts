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

/** Uploads on very slow and broken internet */
const SLOW_LINE = /slow-uploads\.spec\.ts/;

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
    { name: 'phone-webkit', testMatch: /(header-(phone|text)|text-input-marks|steady-taps|live-page-steady|home-late|late-space|notice-clear|missing-pictures|editor-steady|caption-upload|vertical-frame|shorts-tab)\.spec\.ts/, use: { ...devices['iPhone 14'] } },
  ],
  webServer: [
    {
      command: 'node e2e/themes/mock-server.mjs',
      url: `${MOCK_API}/api/profile`,
      reuseExistingServer: !process.env.CI,
      env: { MOCK_API_PORT: String(mockPort), THEMES_ORIGIN: new URL(baseURL).origin },
      stdout: 'ignore',
      stderr: 'pipe',
    },
    ...(process.env.THEMES_BASE_URL ? [] : [{
        command: `pnpm run build && pnpm run start -p ${port}`,
        url: `${baseURL}/en`,
        reuseExistingServer: !process.env.CI,
        timeout: 300_000,
        env: { API_URL: MOCK_API, NEXT_PUBLIC_API_URL: MOCK_API, WWW_URL: 'https://www.example.test', AUTH_PROFILE_URL: 'https://profile.auth.example.test', WEBSOCKET_URL: `${MOCK_API.replace('http', 'ws')}/ws`, NEXT_PUBLIC_WEBSOCKET_URL: `${MOCK_API.replace('http', 'ws')}/ws` },
        stdout: 'ignore' as const,
        stderr: 'pipe' as const,
      }]),
  ],
});
