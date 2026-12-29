import { test as base } from '@playwright/test';
import { createReport, dismissReport, getReport, type AdminReport, type CreateReportOptions } from './api';
import { deleteLocalReports } from './cleanup';
import { collectBrowserDiagnostics } from './browser-diagnostics';
import { examineFrozenPage, isFrozen, watchPage } from './frozen-page';

interface Fixtures {
  /** Create a report for this test; it is dismissed afterwards if still open. */
  makeReport: (options?: CreateReportOptions) => Promise<AdminReport>;
}

export const test = base.extend<Fixtures>({
  // A failed attempt gets the browser's own diagnostics (support/browser-diagnostics.ts), read
  // before the page closes so they show the state it failed in. A page that stopped answering can tell
  // nothing there: support/frozen-page.ts reads what it is running, and ends it
  page: async ({ page, browser }, use, testInfo) => {
    const session = await watchPage(browser, page);
    // eslint-disable-next-line react-hooks/rules-of-hooks
    await use(page);
    if (testInfo.status !== testInfo.expectedStatus) {
      if (session && (await isFrozen(browser, page))) {
        const report = await examineFrozenPage(browser, page, session);
        await testInfo.attach('frozen-page.json', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
        return;
      }
      await collectBrowserDiagnostics(browser, page, testInfo).catch((error) =>
        testInfo.attach('browser-frames.json', { body: JSON.stringify({ error: String(error) }), contentType: 'application/json' }),
      );
    }
  },
  makeReport: async ({}, use) => {
    const created: string[] = [];
    // Playwright's fixture callback is named `use`; it is not a React hook
    // eslint-disable-next-line react-hooks/rules-of-hooks
    await use(async (options) => {
      const report = await createReport(options);
      created.push(report.id);
      return report;
    });
    for (const id of created) {
      const report = await getReport(id).catch(() => null);
      if (report && (report.status === 'pending' || report.status === 'reviewing')) {
        await dismissReport(id);
      }
    }
    // The product never deletes a report; on the local stack the test's own rows go
    await deleteLocalReports(created);
  },
});

export { expect } from '@playwright/test';
