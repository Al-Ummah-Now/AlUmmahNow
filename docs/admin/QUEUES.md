# Admin queues: Action needed and History

Every queue in the videos admin works the same way. A queue has two tabs:

- **Action needed** (the default) lists only the items that still need a decision, oldest first.
- **History** lists the items someone has handled, showing who did what and when, newest first.

AI moderation has a third tab, **Everything checked** (`all`): see [AI moderation: everything checked](#ai-moderation-everything-checked).

Both tabs use the same search and filters. The filters are URL query parameters, so a filtered view can be bookmarked and shared. Each response carries the count for every tab, for the tab badges.

This page covers AI moderation flags, contact messages and errors. Reports follow the same contract in their own PR. The types live in `packages/shared-types/src/admin-queue.ts`. The code is in `apps/admin-api/src/lib/queue/`.

## Endpoints

| Queue | Endpoint | Permission | Row type |
| --- | --- | --- | --- |
| AI moderation flags | `GET /api/moderation/ai/queue` | any admin role (as `/ai/signals`) | `AiQueueItem` |
| Appeals against a hidden comment or chat message | `GET /api/moderation/appeals` (no `q`) | any admin role | `AppealQueueItem` |
| Contact messages | `GET /api/contact/queue` | `contact:read` | `ContactQueueItem` |
| Errors | `GET /api/errors/queue` | `errors:read` (child safety and CSAM case items: super admins) | `ErrorQueueItem` |

All of them answer `{ success: true, result: AdminQueuePage<Row> }`:

```ts
{
  tab: 'action' | 'history',
  items: Row[],
  total: number,                              // = counts[tab]
  counts: { action: number, history: number }, // both tabs, same filters
  limit: number,
  offset: number,
}
```

The older list endpoints (`/ai/signals`, `/contact/messages`, `/errors/groups`) and their parameters are unchanged. The queue endpoints were added next to them.

## Query parameters

The parameters have the same names and meaning on every queue. Each one is optional.

| Parameter | Meaning |
| --- | --- |
| `q` | Search, up to 200 characters. The list and its live autocomplete both send it (with a small `limit` for the suggestions). |
| `tab` | `action` (default) or `history`. |
| `from`, `to` | UTC days (`YYYY-MM-DD`), inclusive, on the tab's date. On Action needed this is when the item came in. On History it is when the item was handled. |
| `actor` | Who handled it: a user id or `me`. Applies to History only. |
| `outcome` | What was done (see the table below). Applies to History only. |
| `type` | The kind of item. AI and appeals: surface (`video_comment`, `live_chat`, `community_post`, `post_comment`, `video_metadata`). Errors: error kind (`unhandled`, `fetch`, `action`, and so on). |
| `category` | The reason. AI: signal category (`S1`–`S14` or an extension such as `spam`). Contact: topic. |
| `assignee` | `me`, `unassigned` or a user id. Contact and errors only. |
| `sort` | `oldest` or `newest`, on the tab's date. Action needed defaults to `oldest` and History to `newest`. AI also offers `priority` and the column sorts below. Errors also offer `count` and `users`. |
| `language`, `result` | AI only: the language of the text (`ar`, `en`, `other`), and what the check itself said (`passed`, `flagged`, `hidden`, `recorded`, `not_checked`). |
| `limit`, `offset` | Page size (1–100, default 25) and offset. All three queues already used offset paging. |

Errors also take `app`, `environment` and `includeTest=1`. Test groups from the release E2E are hidden unless `includeTest=1` is set or the search is an `ERR-…` reference.

Filters that only exist on History (`actor`, `outcome`) do not change the Action needed count. Every other filter applies to both counts, so the badges always match what each tab would show.

## What each tab holds

| Queue | Action needed | History | `outcome` values |
| --- | --- | --- | --- |
| AI moderation | Flags awaiting review (`review_status = 'pending'`) that no reviewer has acted on. | Flags a reviewer called right or wrong, hid or restored, and passed texts a reviewer said the AI missed. | `agree`, `disagree`, `hide`, `restore`, `missed` |
| Appeals | `open` appeals. | Appeals a reviewer upheld (it stays hidden) or overturned (it is shown again). Nobody decides on their own appeal, or on one against their own hiding of the item. | `upheld`, `overturned` |
| Contact | `new` and `open` messages (still waiting for a reply), plus any message whose delivery finally failed (`send_failed`), whatever its status. | `replied`, `closed` and `spam` messages with no failed delivery. | `replied`, `closed`, `spam` |
| Errors | `new` and `acknowledged` groups, plus any group with an open needs-action item, whatever its status. | `resolved` and `ignored` groups with nothing open. | `resolved`, `ignored` |

The Errors page's own badges count causes, not items (#2198): its Needs action tab lists one notice per cause (`GET /api/errors/causes`), and quiet groups leave the badge. See `docs/features/error-reporting.md`, "Needs action: one notice per cause".

Migration `0019_admin_queues.sql` records who handled an item, and when, on the item's own row (`handled_*` columns). History is filtered and sorted by these columns, using an index, instead of reading the audit logs. The columns are written by:

- AI: `reviewSignal` (agree, disagree), `setCommentHidden` (hide, restore) and `markMissed` (missed; taking it back clears the decision).
- Contact: `updateContactMessage` when the status moves to replied, closed or spam. Saving the same status again keeps the first handler. A delivered reply records the reply's author (`recordDelivery`).
- Errors: `setErrorStatus` when a group is resolved or ignored.

The migration fills in these columns for items handled before it ran, using the audit logs: `moderation_actions`, the reply notes and `error_group_activity`. Contact messages closed or marked as spam before the migration have a time but no handler, because the handler was not recorded.

## AI moderation: everything checked

`tab=all` lists every stored check, also the ones that found nothing and the ones that did not run, by the date of the check. `counts` has a third number, `all`. Each tab of the AI queue is counted up to 10,000 (`AI_QUEUE_COUNT_LIMIT`); `more` names the tabs that have more, the page shows "10,000+" for them, and `total` is null when the open tab is one of them (Next still works). Live chat messages that passed are not stored at all, so they are in no list and no count, and the page says so.

Besides the names, every AI row carries:

- `state`: how the item stands now. `waiting`, `not_checked`, `recorded`, `left_up`, `hidden`, `restored` or `passed`. `hiddenBy` says whether the AI or a person hid it, and `skipReason` why a check did not run.
- `place`: the video, post or channel it was written on, with its name and link. For `video_metadata` it is the video itself. That check reads the title and description only. The picture and sound are a separate check (Videos in review, `docs/specs/VIDEO-REVIEW.md`).
- `canHide`: whether hide and restore work on it (video comments and live chat messages).
- `answeredBefore`: it passed because a person had already called the same text of the same item fine (docs/specs/AI-MODERATION.md §6).
- `missedCategory`: what a person says the AI missed in a text it let through.

The column sorts are `confidence`, `reason`, `where` and `state`, each with `_asc` and `_desc`. The orders are `AI_REASON_ORDER` (most serious first), `AI_WHERE_ORDER` and `AI_ITEM_STATES` in shared-types. Equal rows are newest first, then by id, so paging never repeats or skips one. Rows without a value come last both ways.

`GET /api/moderation/ai/summary` says how many items were checked in the last 7 days, how many passed, were marked or could not be checked, and when a check last ran.

An item under a takedown is a super admin's only. For everyone else it is missing from every tab, count, search result, sort and the summary.

## Search

| Queue | `q` matches |
| --- | --- |
| AI moderation | The flagged item's title or text (video title, comment text, post text), the author's name, handle or email, the channel's name or handle, the category (code or name, so "hate" matches `S10` and `sectarian_hate`), and an exact signal, subject, author or channel id. A comment on a video whose title matches is found too. |
| Contact | Sender name and email, message text, topic, and an exact message id. |
| Errors | Message, culprit, route, error name, app, group id, a reference `ERR-XXXX-XXXX` (typed loosely too), and a request id. |

The AI queue stores ids only. It keeps no copy of the content, so edits and erasure take effect at once. To search by name, the queue first looks up the matching ids in the search index (`SEARCH_DB`, owned by api-videos: `content_ownership`, `admin_comments`, `search_posts`). That is one batch of up to 200 ids per kind. The queue then filters its own rows by those ids, using `json_each` lists, in the same batch as the page and the counts.

## Rows carry names and links

Rows show names, not ids. A person is `{ id, name }`, where `name` is the profile's display name, then the handle, then the email stored on the item. It is `null` only when nothing but the id is known; the UI then shows "Unknown" (`ADMIN_QUEUE_LABELS`). The names for a whole page come from one search-index batch, never from one call per row. Without `SEARCH_DB`, rows fall back to the stored email and the queue still works.

Every row has `link: { kind, id, parentId? }`, and `kind` is one of the admin's suggestion kinds:

- AI flags link to their `video`, to their `comment` (`parentId` = video), or to their `post` (`parentId` = channel). A comment on a post links to the post.
- Contact rows link to `contact`.
- Errors rows link to `error`.

`handled` is `{ outcome, by, at }` on History rows and `null` on Action needed rows.

## Labels

`ADMIN_QUEUE_LABELS` in shared-types has the English and Arabic labels for the tab names, the outcomes and "Unknown".
