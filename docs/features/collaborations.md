# Channel collaborations (AUN-958)

A video, or the recording of an ended live stream, can credit other channels as collaborators. The owner's
channel invites, the other channel accepts, and the video then also belongs to that channel's lists.
Switch: `collaborations` (admin → Feature switches), off by default. Data stays when it is off.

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

## When something else ends

`apps/api-videos/src/lib/collaborationsLifecycle.ts`:

| What | Collaborations |
|---|---|
| An invitation past 14 days | closed as `expired` by the daily cron, while the switch is on; reads go by the date and don't wait for it |
| The channel goes to another person | nothing is sent, accepted or declined while either channel's move lock is held (`channel_moving`, also in the statements); what waits, sent or received, is cancelled before the lock is released; credits stay. Leaving is always possible |
| The video moves to another channel | the trigger cancels what waits and ends the new channel's own credit |
| Video in the trash, channel banned or deleted but restorable | nothing is written; reads hide the credit until it returns |
| Video, recording or channel deleted for good | rows and history go, a channel's refusals both ways, in the job that deletes it |
| An account's export | what the person sent, answered or ended, and the channels they refused (`collaborations`) |
| An account erased | its id leaves every row; the other channels' credits stay. Erasure and deletion run whatever the switch says |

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
