# Channel collaborations (AUN-958)

A video, or the recording of an ended live stream, can credit other channels as collaborators. The owner's
channel invites, the other channel accepts, and the video then also belongs to that channel's lists.
Switch: `collaborations` (admin → Feature switches), on by default. Data stays when it is off.

## Where a credit is kept

SEARCH_DB, migration `0190_collaborations.sql`. The video's own record never names a collaborator, so a
client that saves a video cannot change one.

| Table | Holds |
|---|---|
| `collaborations` | one row per invitation: who, on what, its state, the owner's order, whether the channel sees the video's analytics |
| `collaboration_events` | every state a row reached, by whom; `notified_at` empty means the notice is still to be sent |
| `collaboration_refusals` | channels a channel takes no invitations from |

```
waiting → accepted → removed (owner, admin, video moved to that channel) | withdrawn (collaborator)
waiting → declined | expired | cancelled (owner, video moved)
```

A closed row never opens again; another invitation is a new row. Every change is one guarded statement
(`packages/shared-types/src/search/collaborations.ts`), so of two at once only the first wins. Limits are in
`packages/shared-types/src/collaborations.ts`.

## Inviting and answering

`apps/api-videos/src/lib/collaborations.ts`, routes in `src/routers/collaborations.router.ts` and beside the
video, live stream and channel routes.

- **Save** (`PUT …/collaborators`) sends the whole list with the `revision` it was read at. Everything is one
  batch; its first statement fails the batch when the open rows changed since, and the answer is 409
  `changed_elsewhere` with the current list.
- An invitation past its date that the daily job has not closed yet is closed as `expired` in that batch,
  before the new one is written.
- A video whose index row is missing (just uploaded, or a failed write) gets it first. When that fails, the
  answer is 503 and nothing is saved.
- `cannot_invite` never says why. The cause goes to the log.
- A role is needed on the invited channel to open an invitation; without one the answer is 404.
- **What the invited side is shown of a video** has one rule, `isShownToInvited`: nothing that review holds or
  rejected, also after it accepted, and nothing while the invited channel is suspended or hidden. Everything that
  answers that side asks it. Banned people and accounts waiting for deletion get 403 (`COLLABORATION_READS`).
- A channel's choices are `collaborationSettings` on its record, left out of the public channel.
- Accepting asks again what inviting asked (`checkAccept`, and the statement itself): both channels open, no block between
  them, the video still there. A stream on air again answers `accept_after_live`, and a
  video or recording that review holds or rejected `item_not_ready`; the invitation keeps waiting, with the same end
  date, and can be declined. The
  invited channel's own choices are not asked again.
- Refused channels have no limit. The settings give one page (`refusedCursor` for the next); a save adds
  (`refuseChannels`) or takes off (`allowChannels`) single ones.
- A record that can't be read throws. Never treat it as a video that is gone.

## The preview

`GET /api/collaborations/:id/preview` says what plays, `…/preview/captions/:language` gives one track: for any role on the
invited channel, while the invitation waits or is accepted, whatever the video's visibility. The rule is one function,
`collaborationPreviewItem` (`lib/collaborations.ts`). `lib/videoReadAccess.ts` knows nothing of collaborations, so the page,
playback, captions, downloads, comments, share card, embed and playlists stay with the video's own visibility. A new route
that reads a video belongs in the table of `test/collaborations-preview.spec.ts`.

A video that is hidden or in the trash has no preview. One moved to another channel ends its invitations; a credit goes with
it, and so does its preview.

## Shared analytics

`GET /api/collaborations/:id/analytics` gives the credited channel's owner and admins the numbers of that one video, while it
is credited and the owner shares them (`collaborationAnalyticsItem`). They come from `videoAnalyticsInRange`, as on the
video's own page, and the answer's schema leaves out linking sites, campaign names, dislikes and subscribers: add a field
only when it says nothing about the video's channel or a person. Recordings have no analytics of their own, so nothing is
offered for them.

## Scholar sites

A site lists its channel's own videos. `showCollaborations` in its settings (Studio > Site, off unless turned on) adds the ones
it is credited on. The sites Worker (AlUmmahNowUI) sends `collaborations=false` to the channel lists while it is off. A
credited video keeps its address on the videos site and is never in the site's sitemap.

## Names on every answer

`apps/api-videos/src/lib/credits.ts` adds `collaborators` to the finished answer of every route that shows a video or a
recording, after every cache was read, with one read of the index. So nothing caches the names, and a removed or hidden
channel is gone with the server's next answer.

- A new route that answers with videos: add it to `CREDITED_ROUTES`, or to the list with reasons in
  `test/credits-routes.spec.ts`, which fails until one of the two is done.
- The field is left out when there is nobody, while the switch is off, and when the read fails. It is never `[]`.
- It runs inside `viewerBlockFilter`: a video that credits a channel the viewer blocked is left out of the lists that
  filter by blocks. Its direct link still opens.
- `authorRole` on a comment is `creator` or `collaborator`, by the channel it was posted as (`withAuthorRoles`).

## Notices

`apps/api-videos/src/lib/collaborationNotices.ts`, in the app and as push, no email. The group is
`collaborations`: on by default, people can turn it off, and the settings list it only while the feature is on.

| Event | Notice | Told |
|---|---|---|
| `waiting` | `collaborationInvited` | invited channel |
| `accepted`, `declined`, `withdrawn` | `collaborationAccepted`, `…Declined`, `…Withdrawn` | the video's channel |
| `removed` | `collaborationRemoved`; with an admin's reason `…RemovedByTeam` | credited channel; both |
| `file_replaced`, `audience_changed`, `taken_down` | `collaborationFileReplaced`, `…AudienceChanged`, `…TakenDown` | credited channels |

- Told means the channel's owner and admins, never the person who acted. The notice does not say who that was.
  A replaced file keeps who replaced it in `r2.replacedBy` until it is live, only while the switch is on.
- The invited side's title follows `isShownToInvited`; otherwise the notice says "Title not shown". A removal
  keeps the title of that moment on its event (`title`, migration 0192) until the notice is sent.
- Nobody banned or waiting for their account's deletion is told.
- The pushes to phones go out as finished text (`pushTextOf`), so an app from before collaborations shows words too.
- Nobody is told anything of a video or recording under a trust and safety case; a notice still waiting is closed unsent.
- The trigger writes the event with the change. The request sends it after answering; a sweep every 5 minutes
  sends the rest. After 5 tries it is on the Errors page with Retry. Storage that can't be read is a failed
  try, not a video that is gone.
- A notice that is no longer true (the invitation was cancelled) or older than a week is closed unsent.
- Changes to a video or recording that are not a state of a collaboration go through `tellCollaborators`. Each
  has one id (a replaced file: its encode job), and its events are `<id>_<collaboration id>`, so a retry writes
  and sends the same notice, not another.
- A change goes to the channels credited when it happened (`answered_at` not after it), also when Retry writes it later.
  One that could not be written is kept in global_settings `ops/collaboration-changes/` with who made it
  (`lib/collaborationChanges.ts`) until Retry or for 30 days; the Errors page has its id alone.
- Retry skips the age limit only: an invitation that ran out, or a credit that ended, is judged by the time it is sent.
- While the switch is off nothing is written or sent, and Retry answers `feature_off`.

## When something else ends

`apps/api-videos/src/lib/collaborationsLifecycle.ts`:

| What | Collaborations |
|---|---|
| An invitation past 14 days | closed as `expired` by the daily cron, while the switch is on; reads go by the date and don't wait for it |
| The channel goes to another person | nothing is sent, accepted or declined while either channel's move lock is held (`channel_moving`, also in the statements); what waits, sent or received, is cancelled before the lock is released; credits stay. Leaving is always possible |
| The video moves to another channel | the trigger cancels what waits and ends the new channel's own credit |
| Video in the trash, channel banned or deleted but restorable | nothing is written; reads hide the credit until it returns |
| Video, recording or channel deleted for good | rows and history go, a channel's refusals both ways, in the job that deletes it |
| An account's export | what the person sent, answered or ended, the channels they refused, a file they are replacing and a change not told yet (`collaborations`). The videos in an export name nobody else |
| An account erased | its id leaves every row, the notices others hold, the kept changes and `r2.replacedBy`; the other channels' credits stay. Erasure and deletion run whatever the switch says |

## Order and visibility

`collaborations` keeps copies of the video's date, views, format and whether it is public, for list order.
Triggers on `content_ownership` and `live_stream_metadata` write them in the same write as the video's own
index row. Rules for those triggers:

- They must never fail that write: the copied columns have no constraint, and the triggers only update rows.
- A lost index row hides the credit, it never deletes it.
- Whether the **credited channel** is visible is not copied: reads join `search_channels`. A ban writes one row.
- The admin's index rebuild checks the copies and repairs what differs (`collaborationsRepaired` in the job).

## Reading a list

Use the builders in `packages/shared-types/src/search/collaborations.ts`. Each reads its page and a small
constant, however many credits a channel has; `apps/api-videos/test/collaborations-workerd.spec.ts` counts
the rows on the Workers runtime's D1 and prints the table. A list that needs both a channel's own and its
credited videos adds the credited rows as further arms of a UNION ALL, never as an OR.

## Adding to it

- A new column the lists order or filter by: copy it in the triggers, in the invite statement and in
  `repairCollaborationsPage`, all three.
- After a change to the migration: `node --experimental-strip-types scripts/release/schema-snapshot.ts --write`.

## Agents and the command line

The MCP tools (`apps/mcp/src/tools/collaborations.ts`) and `aun` (`packages/cli/src/commands/collaborations.ts`) call the same routes as Studio, with the scopes of `agent-scopes.ts`.

| What | MCP | `aun` |
| --- | --- | --- |
| The channels on a video, or on a recording | `aun_list_collaborations` (`video`), `aun_manage_collaborators` | `videos collaborators` (`--kind stream` for a recording) |
| Invitations, joined videos, preview, shared analytics | `aun_list_collaborations` | `collaborations invitations`, `joined`, `get`, `preview`, `analytics` |
| Accept, decline, leave | `aun_answer_collaboration` | `collaborations accept`, `decline`, `withdraw` |
| Who can invite the channel | `aun_list_collaborations` (`settings`), `aun_update_collaboration_settings` | `collaborations settings` |

- Accepting, leaving and removing a channel are confirmed by the person. Inviting and declining are not: neither changes what viewers see.
- Both take one change at a time and send the whole list the API wants (`editCollaborators`), with the revision they read just before.
