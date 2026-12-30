# Release notes

Videos admin → Release notes shows Site, Admin and device release history. Search by version or copy, or filter Devices by platform. Click a version to get a link to its card. Use Technical details to see PRs, compare changes, migrations and deployed versions. Older releases without bilingual notes show “Summary not written.”

Administrators can edit a release's summary and highlights in English and Arabic. Audit records the editor, time and before/after values. The PR list and deployment record are read-only.

## Publishing

Production release CI publishes `release-notes.json` and matching GitHub release Markdown only after the production job succeeds. The notes include Site and Admin entries. Add `Release note:` and `Release note (ar):` lines to a PR for specific user-facing copy. Security fixes use a generic label. The rollback workflow identifies affected releases by the worker versions it withdrew and adds the rollback run link and the operator’s public reason.

## Indexing

Admin API schedules a release scan every five minutes. Check now queues the same scan. The only GitHub sources are public `github.com` pages read without a token: each repository's `releases.atom` feed, release files and compare patches. The REST API (`api.github.com`) is never used: it allows 60 anonymous requests an hour per IP address, and Workers share their addresses with other Cloudflare customers.

A scan reads one feed page per repository (five requests) and queues only releases that are new or whose text changed. While older device releases are still missing it also reads one older page per device repository (`releases.atom?after=<tag>`). Earlier successful Videos rollouts come from the recorded workflow history. Feeds also list bare tags: a Videos release counts as published when it has `release-notes.json`, a device release when the app-release index has verified it or it has `SHA256SUMS.txt`. For its first 24 hours a release without a written summary is read again every hour, because its files and verified manifest can arrive after the tag.

When a release does not list its pull requests, they come from the subjects of its compare patch. The patch is read as a stream of at most 50 MB, so for a larger release Technical details can miss some PRs; Compare changes has them all. When GitHub still has no patch at the third attempt (at once for HTTP 502 and 504), the release is kept without its PR list, and the job's log says so.

Device summaries use verified manifests from the app-release index. D1 retains the full release history and preserves editorial changes when the source refreshes.

Indexing jobs shows the product, version, state, attempts and next retry time. The Logs disclosure contains technical errors. A job has five attempts. Most failures, a failed database call too, retry after 30 seconds, then 1, 2 and 4 minutes. When GitHub refuses a request (HTTP 403 or 429) the job waits as long as GitHub asks, and at least 15 minutes, 30 minutes, then an hour. After retries are exhausted, open Errors and select Retry; a failed release is also tried again by itself six hours later. A successful run resolves its action item. A newly published release creates an in-app notification for each product it covers.

## Reloading

Videos web and admin compare their loaded build against `/api/build-version` on focus, visibility changes, asset errors and five-minute visible intervals. A newer build opens a floating card in the bottom-end corner with Reload and Later. Later dismisses that version for thirty minutes. Reload confirms in-app if the current editor has unsaved work. Admin also links to What's new.
