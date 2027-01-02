/**
 * A browser driven by automation rather than a person: headless Chrome/Chromium (Playwright, Puppeteer), Lighthouse and
 * PageSpeed. Matched on a request's user agent only to drop its message (page speed, ads shown); it is never kept.
 */
export function isAutomatedAgent(userAgent: string | null | undefined): boolean {
  return /headless|playwright|puppeteer|lighthouse|chrome-lighthouse|pagespeed|phantomjs|selenium/i.test(userAgent ?? '');
}
