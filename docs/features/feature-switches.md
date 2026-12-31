# Feature switches

The videos admin **Features** page turns platform features on and off for everyone, enforced by the
servers (wiki `epics/AUN-FEATURES-feature-switches.md`, decision O39).

## Pieces

| Piece | Where |
|---|---|
| Registry: keys, groups (`FEATURE_GROUPS`, named in `FEATURE_GROUP_TEXT`), en/ar names, one-line descriptions and help, defaults, who may toggle, requirements, settings links, setup notes | `packages/shared-types/src/feature-registry.ts` |
| Storage: `feature_switches`, `feature_switch_changes` (search D1, migration 0077), read/write/history | `packages/shared-types/src/feature-switch-store.ts` |
| Old settings follow the switch (captions settings, YouTube import, social, categorize visibility, tier requests) | `apps/api-videos/src/lib/features/switches.ts` (`overlaySwitch`, `syncLegacySwitch`) |
| `/api/me/features` ANDs the effective switches in; ETag + 304 | `apps/api-videos/src/lib/features/index.ts`, `endpoints/creator/features.ts` |
| Old settings and set-up state for the page | api-videos `GET /internal/admin/features/state` |
| Page API: list, change, history; permissions, super admin, preconditions, audit | `apps/admin-api/src/routers/features.router.ts` |
| The Features page: overview, group bar, filters, rows | `apps/admin-web/src/components/features/`, model in `src/lib/features/page-model.ts` |
| Conditions to turn a switch on | `apps/admin-api/src/lib/feature-preconditions.ts` |
| `/public/features` (www) follows the newsletter switch | `apps/admin-api/src/lib/public-features.ts` |

## Values

- **Stored**: the switch's row; with no row, its old setting (the registry's `legacy` source); else
  the registry default. The first write creates the row; from then on the old setting is not read
  (an old page's own toggle moves the row too, source `legacy_page`, until the Features page
  replaces it).
- **Effective**: stored, every required switch on (`requires`), and not forced off by
  `FEATURES_FORCE_OFF` (`all` or a comma list; local stack and E2E only).

## Old pages keep the switch's rule

A super-admin-only switch with an old setting can't be changed by a plain admin on its old page
either: `PUT /api/content/captions/settings` refuses a change to `viewerDownload.enabled`
(viewer caption download) without super admin (403 `forbidden`, `feature` named); unchanged values
pass. The list comes from the registry (`toggle: 'superAdmin'` with a `captions.` legacy path).

## How fast

Rows are memoised per isolate for 30 s, so every server refuses within 30 s; every app follows
within 2 minutes (`/api/me/features` signed out is `public, max-age=30`, signed in revalidates
with its ETag). A write clears the memo in the isolate that made it.

## Video categories (`videoCategories`)

Hides the categories from viewers for a while, on the web and in the apps, and brings them back
unchanged. It hides; it does not retire: nothing is written to videos or to the category list.

- **Off:** no category rows in `GET /api/discovery/home`, no tiles in `GET /api/explore`, no category
  suggestions, and an empty viewers' list (`GET /api/categories`, `hidden: true`). On the web the Home
  chips, the search filter's category and the category of an old link (`?category=`) go too. The gate
  is `viewerCategoriesOn` (`apps/api-videos/src/lib/viewer-categories.ts`); the web reads `hidden`
  through `useViewerCategories()`.
- **Not touched:** uploads, imports, Studio, templates, admin pages, AI suggestions, ranking, related
  videos, and the kids and age rules. Studio reads `GET /api/categories?list=all`, always the whole list.
- **How fast:** about a minute both ways. The edge copies are keyed by the switch's state, and browsers
  and apps keep these answers for 30 s at most. A screen that is already open keeps what it loaded.
- **On the web, before and without an answer** (one rule for Home, the search filter and its chip,
  `lib/api/categories.ts`): while waiting, 1.5 s at most, nothing is named and its place is kept; with
  no answer, the last one this browser had counts, hidden or shown; with none, the built-in list shows.
- **When the server can't read the switch** (search D1 down): an isolate keeps the last value it read; one that
  never read it shows the categories. This is a display switch, so that is the safe side. Nothing wrong
  is stored: the Home snapshot in R2 always has the category rows, whatever the switch says, and they
  are left out when it is served; what such an isolate puts at the edge has the key for "on", which is
  not read while the switch is off.

A new place that shows categories to viewers must ask `viewerCategoriesOn` (server) or use
`useViewerCategories()` (web), and show nothing for an empty list, never the built-in one.

## API (admin-api)

| Route | Permission | Notes |
|---|---|---|
| `GET /api/features` | `features:read` (admins, super admins, moderators) | `items[]`: `key, enabled, effective, blockedBy, ready, setupNote, envOverride, parked, version, updatedAt, updatedBy{id,name}, canToggle`; `canManage`, `stateAvailable`, `propagationSeconds` |
| `PUT /api/features/:key` | `features:manage` (admins, super admins); super admin for `toggle: 'superAdmin'` | `{ enabled, expectedVersion, undo? }` → `{ previous, enabled, version }`. Stale version: 409 `feature_changed` with `current`. Precondition fails: 409 `feature_precondition` with `message` (caller's language) and `reason {en, ar}` |
| `GET /api/features/:key/history?cursor=` | `features:read` | `items[]`: `id, version, oldEnabled, newEnabled, actor{id,name}, source, createdAt`; 50 per page, `nextCursor` |

Every change is audited in `site_settings_log` (key `feature:<key>`, action `feature.switch`;
Audit page area Settings).

## Adding a switch

1. Add the key to `FEATURE_KEYS` and its entry to `FEATURE_REGISTRY` (group, en/ar text, default,
   toggle, confirm, requires, `userFeatureKeys`); a setup note in `FEATURE_SETUP_NOTES` if it needs
   setup. `line` says in a few words what the feature does; `help` says what people lose while it is
   off (the page shows it under "While it’s off").
2. If the feature has its own settings, set `settingsHref` to the page and #section that hold them,
   and relate the two in admin-web `src/lib/settings-relations.ts`. Without settings, leave it out:
   the row then has no "Open settings". `setupHref` is only for a place where an admin can fix what
   the setup note says is missing.
3. If it has an old setting, name it in `legacy` and make that reader call `overlaySwitch`.
4. If turning it on needs a condition, add a check to `FEATURE_PRECONDITIONS`.
5. Gate its routes (FEAT-2) and its background work (FEAT-5).
