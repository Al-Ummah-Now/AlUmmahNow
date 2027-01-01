# Women blurred in videos

Women in videos are blurred for every viewer, and a switch on the video shows them for that video only.
Spec: wiki `epics/AUN-BLUR-WOMEN-blur-women-in-videos.md`. The feature is behind the `blurWomen` switch
([feature switches](feature-switches.md)): **off everywhere**, and the admin API refuses to turn it on
while videos are not checked.

## What exists now

| Piece | Where |
|---|---|
| The record of a video's check and the rule for which version plays | `packages/shared-types/src/blur-women.ts` |
| The switch and the refusal to turn it on | `feature-registry.ts`, `apps/admin-api/src/lib/feature-preconditions.ts` |
| What the API gives out: one decision, `choosePlayback` | `apps/api-videos/src/lib/media/playback.ts`, `src/lib/blur-women.ts` |
| Covers in every answer | `apps/api-videos/src/middleware/blur-guard.ts`, `src/lib/media/blur-guard.ts` |
| The clear version, after the viewer used the switch on the video | `POST /api/videos/:id/clear-playback` (`endpoints/video/videoPlayback.ts`) |

Nothing checks a video or makes a blurred version yet. While the switch is off every answer is the same
as before.

## The record

`womenBlur` on the stored video, next to `r2`:

- `of`: the clear rendition it belongs to. After a new file or a new encode its blurred versions go on
  playing until the new one has its own; its "no woman" no longer counts.
- `veil`: the version with the whole picture blurred, there before the check ends.
- `result`: `women` or `none`; missing while the check runs, waits or has failed.
- `blurred`: the version with only the women blurred.

Two duties of whoever writes it:

- **A change of visibility** that moves `r2` to the other folder moves `veil` and `blurred` too, in the same write.
  Until that exists a video made private stops playing while the switch is on, and its public blurred files stay
  reachable at their old address: a condition of the lock.
- **A new encode** goes on the record together with its own `veil`. A video with women would go on with the
  blurred version before; one without women has none, and would stop.

## While the switch is on

- `GET /api/videos/:id`, playlists, the play queue, the player's fallback, other sites' player and the admin's
  player get only the blurred version, in `playUrl` and `sources`, so apps already installed are right too.
- `blur: { state }` says what is blurred: `women` (show the switch) or `all` (the whole picture, no switch).
  Missing: nothing is blurred.
- Only `POST /api/videos/:id/clear-playback` names the clear version. An app calls it when the viewer uses the
  switch, never ahead of time, and does not keep the answer: a replay starts blurred.
- Bunny holds no blurred version, so it is not offered for a video whose picture is blurred.
- The clear MP4 (downloads, X, other sites' preview) and the separate sound tracks in the clear folder are not
  given out either, until blurred twins exist.
- People who may edit the video still get its clear files in the editor (`?for=edit`).

A new answer that names a media file must go through `choosePlayback`, or ask `clearIsHidden` first.

**Still open, and why the switch is locked:** stream and file addresses in lists, search results and the video sitemap carry
addresses from the clear folder of a public video (`pub/<id>/<rev>/`), and its stream can be worked out from any
of them. They are closed when the clear version moves to the private folder. The order of the work is in the
spec, §12.

## Which version plays (`blurPlay`)

| The record says | Plays | Switch on the video |
|---|---|---|
| No woman found | The clear version | No |
| A woman found, blurred version ready | The blurred version | Yes |
| Check waiting, running or failed | The whole picture blurred | No |
| A blurred version of the encode before | That one | As before |
| Nothing, or damaged | Nothing | No |

A doubt always gives more blur, never the clear version.

**When the switch can't be read** (the database is away), a server goes by what it read last. One that has read
nothing yet asks `ops/blur-women.json` in `global_settings`, where each server that reads a changed answer leaves
it. If that can't be read either: off while the switch is locked (`BLUR_WOMEN_LOCKED`), blurred once it is not.

Each version is a complete set of files in its own folder with a random name. A blurred playlist never
points into the clear files: their address would be readable in it before the viewer used the switch.

## Covers

A cover's address is stored in many places (the record, lists, the search index, playlists) and shows the
clear version's folder. No list is changed. While the switch is on, every JSON answer of `/api/*` and
`/internal/admin/*` passes one guard, which puts the cover of the version that plays in place of each cover:

| The video | Its cover |
|---|---|
| Women blurred | The blurred version's frame |
| Check waiting, running or failed | The frame with the whole picture blurred |
| No woman found | The automatic frame, as today |
| No record of a check, or a lookup failed | No cover |

- **Pictures a creator uploaded** and imported covers are not checked yet, so the video's own frame is shown
  instead, also on a video without women. This ends when uploaded pictures are checked (spec §12, step 8).
- **Where the decision comes from:** what the playback code decided in the same request, from the video's own record
  (`lib/media/blur-decisions.ts`). A record kept from an earlier request (an expanded playlist, the Shorts list)
  doesn't count: the index can be newer. For other videos the search index (payload `womenBlur`, one query per answer).
  The index can be behind: when it has no note, its write failed and waits for a repair (`index_repairs`), or the address names a version it does not know, the record is read,
  at most 100 per answer. Private videos are not in the index, so theirs are always read.
- **A blurred address never becomes a clear one.** Only where no woman was found does the video's own frame stand in
  for a picture nobody checked.
- The editor's answer (`GET /api/videos/:id?for=edit`, for those who edit the video) keeps the stored address.
  A stand-in that an app sends back when it saves is no new cover.
- Share pictures (`/thumb`, `/og`), feeds and social posts are made from these answers. Copies already at the
  edge stay up to an hour after the switch is turned on.
- Not covered yet: pictures of playlists, channels, posts and live streams (step 8), and lists that the admin
  site reads from the database itself (step 9).
