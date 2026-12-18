# Studio Videos: one filter bar

Owner, 2026-12-15: "you have 2 sets of filters instead of one, enhance the filters UX and combine the
two sets". The bar must not be crowded. The redesign also fixes two defects in the old bar:

1. **There was no "All".** One status was always chosen (Published by default), so a creator could
   never see all their videos at once. **All** is now a status, it is the default, and it has a count.
   All means every video that is not deleted. Recently deleted stays separate.
2. **A chosen filter could not be turned off.** Now, picking the chosen status or value again turns it
   off (back to All or Any). Every chip also has ×. This is the spec that web (`apps/web`) and the native apps
(Apple, Android, Desktop) implement. The API is the same for every client.

The model follows YouTube Studio's Content filter bar: one **Filter** control holds every filter.
Only the filters that are set show, as small chips you can remove. One **Clear all** appears when
anything is set. **Sort** is a separate, small control.

## 1. Layout rule (every client)

| Width | Bar |
|---|---|
| Desktop / tablet (≥ 768 px) | `[Filter] [Search…] [chip ×] [chip ×] … [Clear all]` on the start side, `[⇅ Newest]` on the end side. It fits on one line with 0–3 chips at 1280 px and wraps only past that: the search box shrinks first (to about 96 px, growing back into any free room), chips have no chevron, and sort shows its icon and the current order only (its accessible name is the full "Sort by: Newest"). |
| Phone (< 768 px) | `[Search…] [Filters (n)]` and nothing else. Status, every filter and sort are inside one **Filters** sheet. Chips are not shown on the page. |

- There is no row of dropdowns and no row of always-visible toggles. Status is not a separate
  segmented row: it is the first category inside Filter. Do not show it in both places.
- A filter that is set is a chip: `Visibility: Public ×`, `Status: Drafts ×`, `Has duplicates ×`.
  Status shows as a chip only when it is not All. Tapping the chip text reopens that filter's choices.
  Tapping × removes only that filter (status goes back to All).
- Submenus open beside the Filter menu (the end side; the start side in Arabic), never inside or over it.
- Picking the chosen value again, in the menu or in the sheet, turns that filter off, just as × does.
  Sort is the exception: there is always one order.
- **Clear all** is shown only while at least one chip is set (or the search has text). It removes
  every chip, puts the status back to All and empties the search. It does not change sort.
- The phone **Filters** button shows the number of chips set: `Filters (3)`. Its label is `Filters`
  when nothing is set. The button has the "set" look while n > 0.

### Selected state (look)

Theme tokens only (web: `.aun-filter` in `apps/web/src/theme/system.css`):

- a **chip** (a set filter) and the phone **Filters (n)** button while n > 0: the control surface with
  a 2 px `primary-edge` border, a 14 % primary tint and semibold text (`data-active="true"`).
- a **choice** in the phone sheet: filled like a primary button when chosen (`aria-pressed="true"`),
  outline when not. "All" is a choice too.
- a **menu item** in the Filter menu: a leading check on the chosen value (`menuitemradio` /
  `menuitemcheckbox`, `aria-checked`).

Each of these must reach WCAG 2.2 AA in every theme, in light and dark mode: text 4.5:1, and the
edge 3:1 against the page.

## 2. The filters

| Key (URL and API) | Label (en / ar) | Values | Default | Kind |
|---|---|---|---|---|
| `status` | Status / الحالة | `all`, `published`, `scheduled`, `drafts`, `processing`, `in_review`, `not_approved`, `failed`, `needs_attention`, `deleted` | `all` | single |
| `visibility` | Visibility / الظهور | `all`, `public`, `private` | `all` | single |
| `type` | Type / النوع | `all`, `videos`, `shorts` | `all` | single |
| `duration` | Duration / المدة | `all`, `short` (< 4 min), `medium` (4–20 min), `long` (> 20 min) | `all` | single |
| `uploaded` | Uploaded / تاريخ الرفع | `all`, `7d`, `30d`, `90d`, `365d` | `all` | single |
| `category` | Category / التصنيف | `''` (All) or a category value from `GET /api/categories` | `''` | single |
| `language` | Language / اللغة | `''` (All), `ar`, `en`, `ur`, `fr` (each named in its own language) | `''` | single |
| `duplicates` | Has duplicates / له نسخ مكررة | `true` or absent | absent | yes/no |
| `hasTitleSuggestion` | Has title suggestion / له عنوان مقترح | `true` or absent | absent | yes/no, only for roles that can edit, not in the calendar |
| `q` | Search your videos / ابحث في مرئياتك | free text (≤ 200), title contains | `''` | search box, not a chip |
| `sort` | Sort by / ترتيب حسب | `newest`, `oldest`, `views`, `title` | `newest` | separate control, never a chip, never counted |

Every filter is single-select, including status, with All or Any as the default value. A
multi-status pick (Drafts + Scheduled) is left out on purpose: All plus the status chip covers it
without more API shapes. Filters combine with AND, and every filter applies within the chosen
status.

**Status values (en / ar):** All / الكل, Published / منشور, Scheduled / مجدول, Drafts / مسودات,
Processing / قيد المعالجة, In review / قيد المراجعة, Not approved / لم تتم الموافقة, Failed / فشل,
Needs attention / يحتاج إلى انتباه, Recently deleted / المحذوفة مؤخرًا.

- `all`, `needs_attention` and `deleted` are views, not video states. `all` and `needs_attention` list
  videos of any status. Each row then shows its own status, for example "Drafts", and gets the row
  actions of that status. `deleted` (Recently deleted) is only offered to roles that can delete. It has its own rows
  (Restore, Delete permanently) and ignores the other filters.
- In the status list, each status shows its count from the summary, for example
  `Needs attention (4)`. Recently deleted shows no count.

## 3. URL sync

The URL query string is the state. Every change replaces the URL without scrolling, so a reload or a
shared link shows the same list. A key equal to its default is left out:

```
/{locale}/studio/{channelId}/content/videos?status=drafts&visibility=public&uploaded=30d&duplicates=true&sort=views
```

The parser falls back to the default for any value it does not know: `visibility=nonsense` reads as
`all`, and so does `status=nope`. A URL from before All, such as `?status=published`, still opens
that status. Native apps keep the same keys in their own navigation state (deep links use the web URL).

## 4. API

### List: `GET /api/channels/:id/content`

Query parameters are the keys in §2: `status`, `visibility`, `type`, `duration`, `uploaded`,
`category`, `language`, `duplicates=true`, `hasTitleSuggestion=true`, `q`, `sort`. Add `limit`
(default 30, max 100) and `cursor` (the opaque string from the previous page). Leave out any `all`
or empty value, **except `status`**. Send `status=all` explicitly: when `status` is left out, the API
still answers Published, so clients from before All keep their list.

```jsonc
{ "success": true, "result": {
  "items": [{
    "id": "…", "title": "…", "studioStatus": "published",   // the video's own status (rows of needs_attention mix them)
    "attention": ["caption_failed", "duplicate"],            // why it needs attention, [] when nothing; on every list
    "duplicateGroupId": "g1",                                 // only when the video is in an open duplicate group
    "…": "the rest of a Studio video row"
  }],
  "cursor": "30",            // null on the last page
  "indexComplete": true,
  "reviewQueueMinutes": null
} }
```

### Counts: `GET /api/channels/:id/content/summary`

```jsonc
{ "success": true, "result": { "counts": {
  "all": 13,              // every video that is not deleted (the sum of the statuses)
  "published": 9, "scheduled": 1, "drafts": 1, "processing": 1, "in_review": 0, "not_approved": 1, "failed": 0,
  "needs_attention": 4,   // videos of any status with at least one reason (a video counts once)
  "duplicates": 2         // videos of any status in an open duplicate group
}, "indexComplete": true } }
```

Clients show `needs_attention` next to Status → Needs attention, and `duplicates` next to
Has duplicates. Both come from the D1 search index through indexes, never from a scan
(api-videos `lib/search/ownership.ts`, migration `search/0164_studio_attention.sql`).

## 5. Needs attention reasons

Each row in the Needs attention view, and in the Has duplicates view, shows one chip per reason, in
the order below (most blocking first). Each chip links to the place where the problem is fixed. The
codes come from `@al-ummah/shared-types` `STUDIO_ATTENTION_REASONS`; the strings come from
`studio.videos.attention`.

| Code | en | ar | Source (existing data) | Opens |
|---|---|---|---|---|
| `failed` | Processing failed | فشلت المعالجة | Studio status `failed` (upload or publish failed) | Videos → Status: Failed (Upload again / Process again) |
| `not_approved` | Not approved | لم تتم الموافقة | review status rejected, or hidden by moderation (not a CSAM takedown) | Videos → Status: Not approved (Resubmit / Appeal) |
| `stuck` | Stuck processing | المعالجة متوقفة | still processing 2 h after `r2.queuedAt` / `processingCheck.startedAt` / `dateCreated` (`STUDIO_STUCK_AFTER_MS`) | Videos → Status: Processing |
| `delivery` | Playback problem | مشكلة في التشغيل | `r2.status = failed` or any `media.providers[*].status = failed` on a ready video | the video's edit page |
| `caption_failed` | Captions failed | فشلت الترجمة | latest `caption_jobs` attempt for a kind and language failed | edit page, `#video-edit-subtitles` |
| `placeholder_title` | Needs a title | يحتاج إلى عنوان | no title, or only a camera/file placeholder title (`hasOnlyPlaceholderTitles`) | the video's edit page |
| `missing_thumbnail` | No thumbnail | لا توجد صورة مصغّرة | ready but no `thumbnailUrl` and none pending | edit page, `#video-edit-thumbnail` |
| `thumbnail_mismatch` | Check thumbnail | راجع الصورة المصغّرة | `thumbnailCheck.outcome = flagged` (thumbnail repair job) | edit page, `#video-edit-thumbnail` |
| `duplicate` | Possible duplicate | قد يكون مكررًا | in a `duplicate_groups` group (scope `studio:<channel>`, ≥ 2 members) with a pair nobody dismissed (`duplicate_pair_decisions`) | Studio → Duplicates, that group's compare view: `content/duplicates?group=<duplicateGroupId>` |

The list of reasons has the label "Why it needs attention" / «سبب الحاجة إلى الانتباه». In the Needs
attention view, each row also shows its own status (for example "Published"), and its row actions are
the ones that status has.

## 6. Phone sheet

- The title is `Filters` / `عوامل التصفية`, with `(n)` while filters are set.
- Groups in this order: Status (All first, with counts), Visibility, Type, Duration, Uploaded, Category,
  Language, then the yes/no filters (Has duplicates (n), Has title suggestion), then Sort by.
- Each choice is a pill button, pressed when chosen. A choice applies at once and updates the URL;
  there is no Apply step. Tapping the pressed choice again turns it off (All or Any is pressed again).
- At the bottom: `Clear all` (disabled while nothing is set) and `Show videos` (closes the sheet).

## 7. Empty states

- Filters set and no match: "No videos match these filters." with a **Clear all** button.
- Needs attention with nothing: "Nothing needs your attention." / «لا شيء يحتاج إلى انتباهك.»
- All with nothing: "No videos yet." / «لا توجد مرئيات بعد.» with the Upload invitation (when the
  channel can upload).
