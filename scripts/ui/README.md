# UI checks

`save-ends-page.cjs`: a page's Save is the end of that page (owner 2026-12-20). Run by `apps/admin-web/test/save-ends-page.test.ts` and `apps/web/src/__tests__/save-ends-page.test.ts`.

When it fails:

- **"renders below the Save"**: move that part above the Save or onto its own tab.
- **"has a Save outside `<PageSave>`"**: put the page's Save in `PageSave` (admin: `SettingsPage` with a `SettingsForm` per section). A form for one item goes in a dialog. A filter, search or one-off action goes in the test's list with its reason.
- **"repeats a Save in a list"**: edit each row in a dialog.
