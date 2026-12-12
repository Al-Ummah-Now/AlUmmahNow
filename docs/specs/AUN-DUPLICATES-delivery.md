# Duplicate management delivery plan

The [epic](https://github.com/Al-Ummah-Now/AlUmmahNowWiki/blob/main/epics/AUN-DUPLICATES-find-and-remove-duplicates.md) defines the native API and product behavior. The switch starts off.

## Server PR

1. Add the evidence, pair, dismissal, job, request, preview and removal tables. Generate the search schema snapshot. Keep existing upload claims and use the trusted original upload ID as the digest revision. Read legacy parts by their indexed prefix. Use the existing media pipeline for perceptual evidence and rendition fallback.
2. Use bounded candidate pages keyed by hash, provider item ID, fingerprint, channel and duration. Persist scan checkpoints. Resume interrupted work without publishing partial groups as complete. Attach to completed uploads, imports, audited video mutations and scheduled reconciliation.
3. Add a queue consumer and its dead-letter path. Retain a durable job before sending its queue message and reconcile parked or interrupted messages by state index. Integrate failures with the admin Errors retry endpoint and job logs.
4. Expose the Chanfana routes from the epic and regenerate the checked-in API snapshot. Use the shared Zod request and response schemas. Resolve Studio access from existing channel roles and staff access through existing admin RBAC. Check authorization again when queued work runs. Use the existing Features middleware, assert feature-off responses in both languages, and update the API security metadata.
5. Reuse Studio trash and admin purge. Journal playlist, chapter and caption changes before execution. Persist same-channel redirect associations and revalidate both source visibility at removal and destination visibility on lookup. Test restore, erasure and purge from the ordinary entry points too.
6. Use the canonical collection entry identity and list order in playlist cleanup. Guard revision and ownership and apply changes through existing collection mutation APIs.
7. Run migration, unit, API snapshot and seeded integration tests before review.

## Web PR

Use the existing localized Studio channel layout, Studio content navigation, feature reader, responsive panels and confirmation components. The route is Studio › Content › Duplicates. Place Filters and Scan now by the last-scanned timestamp. Each card presents confidence, the suggested keeper, candidate count and Compare. Compare shows the selected member side by side with the keeper on desktop, and stacked on phone. Keep evidence and destructive selection visible before confirmation. Trash uses the same shell and dates each recovery deadline.

Add the Studio playlist action to the creator's playlist detail menu. The viewer action belongs in the existing playlist menu for the owner. Both use an entry comparison with positions, keeper selection and a confirmation that says how many entries will be removed. Reuse the job refresh and status behavior from Studio. Leave the playlist visible underneath the action, and keep focus on the trigger after closing.

## Videos admin PR

Use the signed-in protected shell and the Videos navigation group. Display channel and confidence filters, a same-channel bulk action, and a cross-channel review filter that presents both channel names and offers comparison and dismissal. Reuse existing Features and Errors surfaces. Use the built-in confirmation dialog and render Retry alongside the job state and sanitized diagnostic history.

## Verification and review

The visual review matrix is Studio groups, compare, trash, Studio playlist action, viewer playlist action and videos admin. Capture desktop and phone, English and Arabic, dark and light. Inspect idle, empty, loading and error states, verify RTL logical order and four-pixel Arabic glyph clearance, and confirm Studio and admin have signed-in headers. Use the existing production-build capture setup with seeded local data and include the review notes alongside frames. Store captures under the dated Git head directory.

Seed and clean up data in local integration and browser tests. Cover false positives, keeper choice, stale revisions, permission changes, interrupted operation replay, playlist order, restore, redirect privacy, and the switch-off case in both locales. Update the wiki and registry after each merge.
