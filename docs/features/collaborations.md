# Channel collaborations (AUN-958)

A video, or the recording of an ended live stream, can credit other channels as collaborators. The owner's
channel invites, the other channel accepts, and the video then also belongs to that channel's lists.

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
