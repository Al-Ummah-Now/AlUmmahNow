# Release notes

Videos admin → Release notes shows Site, Admin and device release history. Search by version or copy, or filter Devices by platform. Click a version to get a link to its card. Use Technical details to see PRs, compare changes, migrations and deployed versions. Older releases without bilingual notes show “Summary not written.”

Administrators can edit a release's summary and highlights in English and Arabic. Audit records the editor, time and before/after values. The PR list and deployment record are read-only.

## Publishing

Production release CI publishes `release-notes.json` and matching GitHub release Markdown only after the production job succeeds. The notes include Site and Admin entries. Add `Release note:` and `Release note (ar):` lines to a PR for specific user-facing copy. Security fixes use a generic label. The rollback workflow identifies affected releases by the worker versions it withdrew and adds the rollback run link and the operator’s public reason.

## Indexing

Admin API schedules a release scan every five minutes. Check now queues the same scan. The GitHub Atom feed is the ongoing source. Historical list pages are read anonymously during backfill, and earlier successful Videos rollouts come from the recorded workflow history. Device summaries use verified manifests from the app-release index. D1 retains the full release history and preserves editorial changes when the source refreshes.

Indexing jobs shows the product, version, state, attempts and next retry time. The Logs disclosure contains technical errors. After retries are exhausted, open Errors and select Retry. A successful run resolves its action item. A newly published release creates an in-app notification for each product it covers.

## Reloading

Videos web and admin compare their loaded build against `/api/build-version` on focus, visibility changes, asset errors and five-minute visible intervals. A newer build opens a floating card in the bottom-end corner with Reload and Later. Later dismisses that version for thirty minutes. Reload confirms in-app if the current editor has unsaved work. Admin also links to What's new.
