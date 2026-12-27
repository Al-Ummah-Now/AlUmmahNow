# UI checks

`save-ends-page.cjs`: a page's Save is the end of that page (owner 2026-12-20). Run by `apps/admin-web/test/save-ends-page.test.ts` and `apps/web/src/__tests__/save-ends-page.test.ts`.

When it fails:

- **"renders below the Save"**: move that part above the Save or onto its own tab.
- **"has a Save outside `<PageSave>`"**: put the page's Save in `PageSave` (admin: `SettingsPage` with a `SettingsForm` per section). A form for one item goes in a dialog. A filter, search or one-off action goes in the test's list with its reason.
- **"repeats a Save in a list"**: edit each row in a dialog.

`own-side.cjs`: a title, name or description with `dir="auto"` on a line of its own starts at the page's side. Run by `apps/admin-web/test/own-side.test.ts` and `apps/web/src/components/__tests__/title-direction.test.ts`. When it fails, add the `own-dir` class to the line it names. A title cut after several lines (`line-clamp-2`, or `-webkit-line-clamp` in a theme file) needs it too, without `text-balance`; a new class that clamps also goes in the `.own-dir` rule in `theme/system.css`, which makes the title's box hug its text so it starts with the line under it.
